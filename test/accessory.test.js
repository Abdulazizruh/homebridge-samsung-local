import assert from 'node:assert/strict';
import test from 'node:test';
import { AcAccessory, accessoryName } from '../src/homekit/acAccessory.js';
import { UUID_NAMESPACE } from '../src/settings.js';
import { FakeLink, fixture, makeApi, quietLog } from './support.js';

const V = 'x.com.samsung.da.';
const wf = fixture('ac_windfree');

/** Minimal appliance behaviour for the in-memory link. */
function apply(resources, write) {
  const href = `/${write.path.join('/')}`;
  if (href === '/mode/vs/0' && write.body[`${V}options`]) {
    for (const token of write.body[`${V}options`]) {
      const list = resources[href][`${V}options`];
      const i = list.findIndex((x) => x.startsWith(`${token.split('_')[0]}_`));
      if (i >= 0) { list[i] = token; } else { list.push(token); }
    }
    return;
  }
  Object.assign(resources[href], write.body);
}

function setup({ features, resources = wf.resources, on = true, tempStep = null, style } = {}) {
  const api = makeApi();
  const res = structuredClone(resources);
  res['/power/vs/0'][`${V}power`] = on ? 'On' : 'Off';
  res['/mode/vs/0'][`${V}modes`] = ['Cool'];
  const link = new FakeLink(res, apply);
  const accessory = new api.platformAccessory('Test Local', api.hap.uuid.generate(`${UUID_NAMESPACE}test`));
  accessory.context.deviceId = wf.identity.di;
  const handler = new AcAccessory({ api, log: quietLog, accessory, link, displayName: 'Test Local', features, tempStep, ...(style ? { style } : {}) });
  const C = api.hap.Characteristic;
  const svc = (key) => handler.services.get(key);
  const set = (key, char, value) => svc(key).getCharacteristic(char).handleSetRequest(value);
  const get = (key, char) => svc(key).getCharacteristic(char).handleGetRequest();
  return { api, link, accessory, handler, C, svc, set, get, res: link.resources };
}

test('layout: one accessory groups thermostat, fan, mode switches, light and sensors', () => {
  const { handler, accessory, api } = setup();
  const keys = [...handler.services.keys()].sort();
  assert.deepEqual(keys, ['dry', 'fan', 'fanAuto', 'fanOnly', 'fanTurbo', 'fast', 'filter', 'humidity', 'light', 'quiet', 'thermostat', 'windFree']);
  assert.ok(accessory.getService(api.hap.Service.Thermostat).isPrimaryService);
  // Optional services are opt-in.
  const more = setup({ features: { sleep: true, fanSpeedSwitches: true, beep: true } });
  for (const key of ['sleep', 'fanLow', 'fanMedium', 'fanHigh', 'beep']) {
    assert.ok(more.handler.services.has(key), key);
  }
});

test('layout: services the appliance does not support are not created', () => {
  const res = structuredClone(wf.resources);
  delete res['/mode/convenient/vs/0'];
  delete res['/humidity/vs/0'];
  res['/mode/vs/0'][`${V}supportedModes`] = ['Cool', 'Wind'];
  const { handler, svc, C } = setup({ resources: res });
  for (const key of ['windFree', 'fast', 'quiet', 'humidity', 'dry']) {
    assert.ok(!handler.services.has(key), key);
  }
  const T = C.TargetHeatingCoolingState;
  assert.deepEqual(svc('thermostat').getCharacteristic(T).props.validValues, [T.OFF, T.COOL]);
});

test('thermostat: Celsius, appliance range, real state', async () => {
  const { svc, get, C } = setup();
  const target = svc('thermostat').getCharacteristic(C.TargetTemperature);
  assert.deepEqual([target.props.minValue, target.props.maxValue, target.props.minStep], [16, 30, 1]);
  assert.equal(await get('thermostat', C.CurrentTemperature), 27);
  assert.equal(await get('thermostat', C.TargetTemperature), 26);
  assert.equal(await get('thermostat', C.TemperatureDisplayUnits), C.TemperatureDisplayUnits.CELSIUS);
  assert.equal(await get('thermostat', C.TargetHeatingCoolingState), C.TargetHeatingCoolingState.COOL);
});

test('thermostat in Auto: both ends of the range show the one target, and moving one end sets it', async () => {
  const res = structuredClone(wf.resources);
  const { svc, get, set, link, C, res: live } = setup({ resources: res });
  live['/mode/vs/0'][`${V}modes`] = ['Auto'];
  link.report?.();
  const thermostat = svc('thermostat');
  for (const c of [C.CoolingThresholdTemperature, C.HeatingThresholdTemperature]) {
    assert.ok(thermostat.testCharacteristic(c), c.name);
    const char = thermostat.getCharacteristic(c);
    assert.deepEqual([char.props.minValue, char.props.maxValue], [16, 30], 'the unit range, not HomeKit\'s 0–25 for heating');
    assert.equal(await get('thermostat', c), 26);
  }
  // Apple Home sends the moved end and the unchanged one: only the move is sent to the unit.
  await Promise.all([set('thermostat', C.HeatingThresholdTemperature, 26), set('thermostat', C.CoolingThresholdTemperature, 24)]);
  assert.equal(link.sent.length, 1, 'one command, for the end that moved');
  assert.equal(await get('thermostat', C.HeatingThresholdTemperature), 24);
});

test('thermostat without Auto: no range is added', () => {
  const res = structuredClone(wf.resources);
  res['/mode/vs/0'][`${V}supportedModes`] = ['Cool', 'Wind'];
  const { svc, C } = setup({ resources: res });
  assert.ok(!svc('thermostat').testCharacteristic(C.CoolingThresholdTemperature));
  assert.ok(!svc('thermostat').testCharacteristic(C.HeatingThresholdTemperature));
});

test('thermostat: choosing a mode while off powers on first, then sets the mode', async () => {
  const { link, set, C } = setup({ on: false });
  await set('thermostat', C.TargetHeatingCoolingState, C.TargetHeatingCoolingState.HEAT);
  assert.deepEqual(link.sent.map((w) => w.path.join('/')), ['power/vs/0', 'mode/vs/0']);
  assert.deepEqual(link.sent[1].body, { [`${V}modes`]: ['Heat'] });
});

test('one command, one beep: switching on in the mode it was left in sends power only, even when several tiles ask', async () => {
  const { link, set, C } = setup({ on: false, features: { light: true } });
  // Apple Home sends "Cool" to the thermostat, "on" to the fan and the target temperature together.
  await Promise.all([
    set('thermostat', C.TargetHeatingCoolingState, C.TargetHeatingCoolingState.COOL),
    set('fan', C.Active, 1),
    set('thermostat', C.TargetTemperature, 26),
  ]);
  assert.deepEqual(link.sent.map((w) => w.path.join('/')), ['power/vs/0']);
});

test('one command, one beep: switching off sends power only; the display setting is left alone', async () => {
  const { link, set, C } = setup({ features: { light: true } });
  await Promise.all([
    set('thermostat', C.TargetHeatingCoolingState, C.TargetHeatingCoolingState.OFF),
    set('light', C.On, false),
    set('fan', C.Active, 0),
  ]);
  assert.deepEqual(link.sent.map((w) => w.path.join('/')), ['power/vs/0']);
  // A value the appliance already has is not sent again.
  link.sent.length = 0;
  await set('thermostat', C.TargetHeatingCoolingState, C.TargetHeatingCoolingState.OFF);
  assert.equal(link.sent.length, 0);
});

test('Auto and Turbo are explicit choices, not slider positions', async () => {
  const { link, set, get, svc, C } = setup();
  await set('fanTurbo', C.On, true);
  assert.deepEqual(link.sent.at(-1), { path: ['wind', 'strength', 'vs', '0'], body: { [`${V}modes`]: '4' } });
  assert.equal(await get('fanTurbo', C.On), true);
  assert.equal(await get('fanAuto', C.On), false);
  assert.equal(await get('fan', C.RotationSpeed), 100);
  await set('fanAuto', C.On, true);
  assert.equal(link.sent.at(-1).body[`${V}modes`], '0');
  assert.equal(await get('fan', C.TargetFanState), C.TargetFanState.AUTO);
  assert.equal(await get('fanTurbo', C.On), false);
  // The slider has four real steps and no "auto" or "turbo by accident" position.
  assert.equal(svc('fan').getCharacteristic(C.RotationSpeed).props.minStep, 25);
  await set('fan', C.RotationSpeed, 50);
  assert.equal(link.sent.at(-1).body[`${V}modes`], '2');
});

test('fan slider: zero means Auto and never powers off', async () => {
  const { link, set, get, C, res } = setup();
  await set('fan', C.RotationSpeed, 75);
  assert.equal(res['/wind/strength/vs/0'][`${V}modes`], '3');
  await set('fan', C.RotationSpeed, 0);
  assert.equal(res['/wind/strength/vs/0'][`${V}modes`], '0');
  await set('fan', C.Active, 0); // HomeKit sends this right after a zero speed
  assert.equal(await get('fan', C.RotationSpeed), 0);
  assert.equal(await get('fanAuto', C.On), true);
  assert.equal(res['/power/vs/0'][`${V}power`], 'On');
  assert.ok(link.sent.every((w) => w.path[0] !== 'power'));
});

test('special modes: turning one off never powers off and never cancels another', async () => {
  const { link, set, get, C, res } = setup();
  await set('windFree', C.On, true);
  assert.equal(res['/mode/convenient/vs/0'][`${V}modes`], 'Nano');
  const before = link.sent.length;
  await set('quiet', C.On, false); // Quiet is not active
  await set('fast', C.On, false);
  assert.equal(link.sent.length, before, 'no write for an inactive mode');
  assert.equal(await get('windFree', C.On), true);
  await set('quiet', C.On, true); // the appliance has one slot: Quiet replaces WindFree
  assert.equal(await get('quiet', C.On), true);
  assert.equal(await get('windFree', C.On), false);
  await set('quiet', C.On, false);
  assert.equal(res['/mode/convenient/vs/0'][`${V}modes`], 'Off');
  assert.equal(res['/power/vs/0'][`${V}power`], 'On');
  assert.ok(link.sent.every((w) => w.path[0] !== 'power'));
});

test('unintended shutdown: the fan tile and mode switches cannot power off the unit', async () => {
  const { link, set, C, res } = setup();
  await set('fan', C.Active, 0);
  await set('fan', C.RotationSpeed, 0);
  assert.equal(link.sent.length, 0);
  await set('dry', C.On, true);
  await set('dry', C.On, false); // leaves Dry for the previous main mode
  assert.deepEqual(res['/mode/vs/0'][`${V}modes`], ['Cool']);
  assert.equal(res['/power/vs/0'][`${V}power`], 'On');
  assert.ok(link.sent.every((w) => w.path[0] !== 'power'));
});

test('power off: every tile of the accessory shows off at once, before the appliance reports', async () => {
  const { set, svc, C, res } = setup({ features: { light: true } });
  res['/mode/convenient/vs/0'][`${V}modes`] = 'Speed';
  assert.equal(svc('fan').getCharacteristic(C.Active).value, 1);
  await set('thermostat', C.TargetHeatingCoolingState, C.TargetHeatingCoolingState.OFF);
  assert.equal(svc('fan').getCharacteristic(C.Active).value, 0);
  assert.equal(svc('thermostat').getCharacteristic(C.CurrentHeatingCoolingState).value, C.CurrentHeatingCoolingState.OFF);
  for (const key of ['fast', 'windFree', 'quiet', 'dry', 'fanOnly', 'fanAuto', 'fanTurbo', 'light']) {
    assert.equal(svc(key).getCharacteristic(C.On).value, false, key);
  }
});

test('external change: remote or Samsung app changes show up in HomeKit', () => {
  const { link, svc, C, res } = setup();
  res['/power/vs/0'][`${V}power`] = 'Off';
  res['/mode/convenient/vs/0'][`${V}modes`] = 'Speed';
  res['/wind/strength/vs/0'][`${V}modes`] = '4';
  res['/temperature/desired/0'].temperature = 21;
  link.report();
  assert.equal(svc('thermostat').getCharacteristic(C.TargetHeatingCoolingState).value, C.TargetHeatingCoolingState.OFF);
  assert.equal(svc('thermostat').getCharacteristic(C.TargetTemperature).value, 21);
  assert.equal(svc('fast').getCharacteristic(C.On).value, true);
  assert.equal(svc('fanTurbo').getCharacteristic(C.On).value, true);
  assert.equal(svc('fan').getCharacteristic(C.Active).value, 0);
});

test('confirmation: a refused command fails in HomeKit instead of pretending success', async () => {
  const { link, set, get, C } = setup();
  link.accept = false;
  await assert.rejects(() => set('windFree', C.On, true), (err) => (err?.hapStatus ?? err) === -70402);
  assert.equal(await get('windFree', C.On), false);
});

test('confirmation: a stale read right after a write does not bounce the tile', async () => {
  const { link, set, svc, C } = setup();
  link.apply = null; // the appliance acknowledged but has not applied yet
  link.autoReport = false;
  await set('light', C.On, false);
  svc('light').updateCharacteristic(C.On, false); // what HomeKit shows after its own set
  link.report(); // stale: still lit
  assert.equal(svc('light').getCharacteristic(C.On).value, false, 'held during the settle window');
});

test('confirmation: Apple Home asking again before the appliance reports gets the value just set, on every tile', async () => {
  const { link, set, get, C, res } = setup();
  link.apply = null; // the appliance acknowledged but has not applied yet
  link.autoReport = false;
  await set('light', C.On, false);
  assert.equal(await get('light', C.On), false, 'the display stays off; it was read back as on before');
  await set('fast', C.On, true);
  assert.equal(await get('fast', C.On), true);
  await set('thermostat', C.TargetTemperature, 19);
  assert.equal(await get('thermostat', C.TargetTemperature), 19);
  // Once the appliance reports, its own state is what the tile shows.
  res['/temperature/desired/0'].temperature = 19;
  res['/mode/convenient/vs/0'][`${V}modes`] = 'Speed';
  res['/light/vs/0'] = { ...res['/light/vs/0'], [`${V}lightIndicator`]: 'Off' };
  link.report();
  assert.equal(await get('thermostat', C.TargetTemperature), 19);
  assert.equal(await get('fast', C.On), true);
});

test('availability: offline shows No Response; services survive', async () => {
  const { link, get, handler, C } = setup();
  const count = handler.services.size;
  link.setOnline(false);
  await assert.rejects(() => get('thermostat', C.CurrentTemperature), (err) => (err?.hapStatus ?? err) === -70402);
  await assert.rejects(() => get('windFree', C.On), (err) => (err?.hapStatus ?? err) === -70402);
  assert.equal(handler.services.size, count);
  link.setOnline(true);
  assert.equal(await get('thermostat', C.CurrentTemperature), 27);
});

test('unreachable: every tile of the air conditioner says "No Response" at once, and the next reading puts the values back', () => {
  const { link, handler, C } = setup();
  const FAIL = -70402; // SERVICE_COMMUNICATION_FAILURE
  const code = (key, char) => handler.services.get(key).getCharacteristic(char).statusCode;
  link.setOnline(false);
  assert.equal(code('thermostat', C.TargetHeatingCoolingState), FAIL);
  assert.equal(code('fan', C.Active), FAIL);
  assert.equal(code('windFree', C.On), FAIL);
  assert.equal(code('light', C.On), FAIL);
  assert.equal(code('humidity', C.CurrentRelativeHumidity), FAIL);
  link.setOnline(true);
  assert.equal(code('fan', C.Active), 0);
  assert.equal(code('windFree', C.On), 0);
});

test('energy: W and kWh use Eve characteristics on the thermostat, no fake sensor types', () => {
  const { svc, handler, accessory, api } = setup();
  const t = svc('thermostat');
  assert.equal(t.getCharacteristic(handler.eve.TotalConsumption).value, 320.47);
  assert.equal(t.getCharacteristic(handler.eve.TotalConsumption).props.unit, 'kWh');
  assert.equal(t.getCharacteristic(handler.eve.Consumption).props.unit, 'W');
  for (const type of [api.hap.Service.LightSensor, api.hap.Service.Outlet, api.hap.Service.AirQualitySensor]) {
    assert.equal(accessory.getService(type), undefined);
  }
});

test('naming: the accessory is named exactly as typed', () => {
  assert.equal(accessoryName('Living Room AC'), 'Living Room AC');
  assert.equal(accessoryName('  Bedroom Local '), 'Bedroom Local');
  assert.equal(accessoryName(''), 'Samsung AC');
});

test('display light: shown off while the air conditioner is off, even if its light setting is on', async () => {
  const off = setup({ on: false });
  assert.equal(await off.get('light', off.C.On), false);
  const on = setup({ on: true });
  assert.equal(await on.get('light', on.C.On), true);
});

test('on, off and on again quickly: every change is sent, and the unit ends as the tile shows', async () => {
  const { link, set, get, C } = setup();
  link.autoReport = false;
  link.apply = null; // acknowledged at once, reported only later: the reading still shows WindFree off
  await set('windFree', C.On, true);
  await set('windFree', C.On, false); // before any reading shows it on: still sent
  await set('windFree', C.On, true); // not mistaken for the first "on"
  assert.equal(link.sent.length, 3, 'on, off and on all reach the appliance');
  assert.match(JSON.stringify(link.sent[1]), /Off/);
  assert.equal(await get('windFree', C.On), true);
});

test('switching a mode off that the appliance already reports off sends nothing', async () => {
  const { link, set, C } = setup();
  await set('windFree', C.On, false);
  assert.equal(link.sent.length, 0);
});

test('every switch: on and straight off again before the appliance reports, both are sent', async () => {
  for (const key of ['windFree', 'fast', 'quiet', 'dry', 'fanOnly', 'fanTurbo', 'fanAuto', 'light']) {
    const { link, set, get, C, svc } = setup({ features: { light: true } });
    if (!svc(key)) { continue; }
    const before = await get(key, C.On);
    link.autoReport = false;
    link.apply = null; // acknowledged, not reported yet
    await set(key, C.On, !before);
    await set(key, C.On, before);
    assert.equal(link.sent.length, 2, `${key}: the change and its reverse both reach the appliance`);
    assert.equal(await get(key, C.On), before, `${key}: the tile shows the last wish`);
  }
});

test('modes: Dry and straight back, before the appliance reports, ends in the mode it came from', async () => {
  const { link, set, C, res } = setup();
  res['/mode/vs/0'][`${V}modes`] = ['Cool'];
  link.autoReport = false;
  link.apply = null;
  await set('dry', C.On, true);
  await set('dry', C.On, false);
  const modes = link.sent.filter((w) => w.path.join('/') === 'mode/vs/0' && w.body[`${V}modes`]).map((w) => w.body[`${V}modes`][0]);
  assert.deepEqual(modes, ['Dry', 'Cool']);
});

// ------------------------------------------------- air conditioner page style

function cooler(options = {}) {
  const api = makeApi();
  const res = structuredClone(options.resources ?? wf.resources);
  res['/power/vs/0'][`${V}power`] = options.on === false ? 'Off' : 'On';
  res['/mode/vs/0'][`${V}modes`] = ['Cool'];
  const link = new FakeLink(res, apply);
  const accessory = options.accessory ?? new api.platformAccessory('Test Local', api.hap.uuid.generate(`${UUID_NAMESPACE}test`));
  accessory.context.deviceId = wf.identity.di;
  const make = (style) => new AcAccessory({ api: options.api ?? api, log: quietLog, accessory, link, displayName: 'Test Local', features: options.features, style });
  const handler = make(options.style ?? 'heaterCooler');
  const C = api.hap.Characteristic;
  const svc = (key) => handler.services.get(key);
  const set = (key, char, value) => svc(key).getCharacteristic(char).handleSetRequest(value);
  const get = (key, char) => svc(key).getCharacteristic(char).handleGetRequest();
  return { api, link, accessory, handler, make, C, svc, set, get };
}

test('air conditioner page: one primary tile holds speed, filter, humidity; up-and-down swing is on the fan tile', async () => {
  const { handler, accessory, api, C, get, svc } = cooler();
  const S = api.hap.Service;
  assert.ok(accessory.getService(S.HeaterCooler).isPrimaryService);
  assert.equal(accessory.getService(S.Thermostat), undefined);
  for (const key of ['fan', 'humidity', 'filter', 'light', 'dry', 'windFree']) {
    assert.ok(handler.services.has(key), key);
  }
  const page = svc('heaterCooler');
  for (const c of [C.RotationSpeed, C.FilterChangeIndication, C.FilterLifeLevel, C.CurrentRelativeHumidity,
    C.CoolingThresholdTemperature, C.HeatingThresholdTemperature]) {
    assert.ok(page.testCharacteristic(c), c.name);
  }
  // A tap on the tile repeats the last on/off control used in the page: power must be the only one.
  assert.ok(!page.testCharacteristic(C.SwingMode), 'no swing in the air conditioner page');
  assert.ok(svc('fan').testCharacteristic(C.SwingMode), 'up and down on the fan tile');
  const T = C.TargetHeaterCoolerState;
  assert.deepEqual(page.getCharacteristic(T).props.validValues, [T.AUTO, T.HEAT, T.COOL]);
  assert.equal(await get('heaterCooler', C.Active), 1);
  assert.equal(await get('heaterCooler', T), T.COOL);
  assert.equal(await get('heaterCooler', C.CurrentHeaterCoolerState), C.CurrentHeaterCoolerState.COOLING);
  assert.equal(await get('heaterCooler', C.CoolingThresholdTemperature), 26);
  assert.equal(await get('heaterCooler', C.RotationSpeed), 0); // Auto
});

test('air conditioner page: a cool-only unit gets one temperature and no unsupported parts', () => {
  const res = structuredClone(wf.resources);
  res['/mode/vs/0'][`${V}supportedModes`] = ['Cool', 'Dry'];
  delete res['/humidity/vs/0'];
  const { svc, C } = cooler({ resources: res });
  const page = svc('heaterCooler');
  assert.ok(page.testCharacteristic(C.CoolingThresholdTemperature));
  assert.ok(!page.testCharacteristic(C.HeatingThresholdTemperature));
  assert.ok(!page.testCharacteristic(C.CurrentRelativeHumidity));
  assert.deepEqual(page.getCharacteristic(C.TargetHeaterCoolerState).props.validValues, [C.TargetHeaterCoolerState.COOL]);
});

test('air conditioner page: a unit with Cool and Auto but no Heat gets both ends of the range for Auto', async () => {
  const res = structuredClone(wf.resources);
  res['/mode/vs/0'][`${V}supportedModes`] = ['Cool', 'Dry', 'Auto'];
  const { svc, set, get, link, C } = cooler({ resources: res });
  const page = svc('heaterCooler');
  for (const c of [C.CoolingThresholdTemperature, C.HeatingThresholdTemperature]) {
    assert.ok(page.testCharacteristic(c), c.name);
    assert.deepEqual([page.getCharacteristic(c).props.minValue, page.getCharacteristic(c).props.maxValue], [16, 30]);
    assert.equal(await get('heaterCooler', c), 26);
  }
  const T = C.TargetHeaterCoolerState;
  assert.deepEqual(page.getCharacteristic(T).props.validValues, [T.AUTO, T.COOL], 'Heat is still not offered');
  await Promise.all([set('heaterCooler', C.CoolingThresholdTemperature, 26), set('heaterCooler', C.HeatingThresholdTemperature, 22)]);
  assert.equal(link.sent.length, 1, 'one command, for the end that moved');
  assert.equal(await get('heaterCooler', C.CoolingThresholdTemperature), 22);
});

test('air conditioner page: switching on with a mode sends power then mode, once', async () => {
  const { link, set, C } = cooler({ on: false });
  await Promise.all([
    set('heaterCooler', C.Active, 1),
    set('heaterCooler', C.TargetHeaterCoolerState, C.TargetHeaterCoolerState.HEAT),
  ]);
  assert.deepEqual(link.sent.map((w) => w.path.join('/')), ['power/vs/0', 'mode/vs/0']);
  assert.deepEqual(link.sent[1].body, { [`${V}modes`]: ['Heat'] });
});

test('air conditioner page: a scene that switches off is never taken for a switch-on', async () => {
  const { link, set, C } = cooler();
  await Promise.all([
    set('heaterCooler', C.TargetHeaterCoolerState, C.TargetHeaterCoolerState.COOL),
    set('heaterCooler', C.Active, 0),
    set('heaterCooler', C.RotationSpeed, 0),
  ]);
  assert.deepEqual(link.sent.map((w) => [w.path.join('/'), w.body[`${V}power`]]), [['power/vs/0', 'Off']]);
});

test('air conditioner page: fan speed 0 is Auto and never switches off, the same as the fan tile', async () => {
  const { link, set, C } = cooler();
  const fan = () => JSON.stringify(link.sent.at(-1).body);
  await set('heaterCooler', C.RotationSpeed, 100);
  const fast = fan();
  await Promise.all([set('heaterCooler', C.RotationSpeed, 0), set('heaterCooler', C.Active, 0)]);
  assert.ok(!link.sent.some((w) => w.path.join('/') === 'power/vs/0'), 'not powered off');
  assert.notDeepEqual(fan(), fast); // back to Auto
  assert.equal(link.sent.at(-1).path.join('/'), link.sent.at(-2).path.join('/'));
});

test('air conditioner page: swing inside moves up and down only, left and right is kept', async () => {
  const { verticalSwing } = await import('../src/homekit/acAccessory.js');
  const all = ['off', 'both', 'vertical', 'horizontal'];
  assert.equal(verticalSwing(all, 'off', true), 'vertical');
  assert.equal(verticalSwing(all, 'horizontal', true), 'both');
  assert.equal(verticalSwing(all, 'both', false), 'horizontal');
  assert.equal(verticalSwing(all, 'vertical', false), 'off');
  assert.equal(verticalSwing(all, 'both', true), null);
  assert.equal(verticalSwing(all, 'horizontal', false), null);
  assert.equal(verticalSwing(['off', 'both'], 'off', true), 'both');
  assert.equal(verticalSwing(['off', 'both'], 'both', false), 'off');
});

test('air conditioner style: switching replaces the main tile and keeps a name typed in the Home app', () => {
  const { accessory, api, make, C } = cooler({ style: 'thermostat' });
  const S = api.hap.Service;
  accessory.getService(S.Thermostat).setCharacteristic(C.ConfiguredName, 'Bedroom');
  make('heaterCooler');
  assert.equal(accessory.getService(S.Thermostat), undefined);
  assert.equal(accessory.getService(S.HeaterCooler).getCharacteristic(C.ConfiguredName).value, 'Bedroom');
  make('thermostat');
  assert.equal(accessory.getService(S.HeaterCooler), undefined);
  assert.equal(accessory.getService(S.Thermostat).getCharacteristic(C.ConfiguredName).value, 'Bedroom');
});

test('air conditioner style: a name the plugin gave follows the appliance name', () => {
  const { accessory, api, make, C } = cooler({ style: 'thermostat' });
  make('heaterCooler');
  assert.equal(accessory.getService(api.hap.Service.HeaterCooler).getCharacteristic(C.ConfiguredName).value, 'Test Local');
});

test('air conditioner page: unreachable shows No Response; the temperature moves one degree a step', async () => {
  const { handler, svc, C, link } = cooler();
  assert.equal(svc('heaterCooler').getCharacteristic(C.CoolingThresholdTemperature).props.minStep, 1);
  link.online = false;
  link.emit('availability', false, { code: 'timeout' });
  assert.ok(svc('heaterCooler').getCharacteristic(C.Active).value instanceof Error || !handler.online);
  await assert.rejects(() => svc('heaterCooler').getCharacteristic(C.Active).handleGetRequest());
});

test('left-right swing: an optional switch of its own that moves only that axis', async () => {
  const { axisSwing } = await import('../src/homekit/acAccessory.js');
  const all = ['off', 'both', 'vertical', 'horizontal'];
  assert.equal(axisSwing(all, 'off', 'horizontal', true), 'horizontal');
  assert.equal(axisSwing(all, 'vertical', 'horizontal', true), 'both');
  assert.equal(axisSwing(all, 'both', 'horizontal', false), 'vertical');
  assert.equal(axisSwing(all, 'horizontal', 'horizontal', false), 'off');
  assert.equal(axisSwing(all, 'vertical', 'horizontal', false), null);
  assert.ok(!cooler().handler.services.has('swingLR'), 'off unless ticked');
  const { handler, link, set, get, C } = cooler({ features: { swingLR: true } });
  assert.ok(handler.services.has('swingLR'));
  assert.equal(await get('swingLR', C.On), false);
  await set('fan', C.SwingMode, 1);
  await set('swingLR', C.On, true);
  assert.equal(handler.model.state.swing, 'both');
  await set('fan', C.SwingMode, 0);
  assert.equal(handler.model.state.swing, 'horizontal');
  assert.ok(link.sent.length >= 3);
});

test('naming: the main tile carries the appliance name either way, each part the appliance name and its own', () => {
  const { svc, C } = cooler({ features: { swingLR: true } });
  assert.equal(svc('heaterCooler').getCharacteristic(C.ConfiguredName).value, 'Test Local');
  assert.equal(svc('swingLR').getCharacteristic(C.ConfiguredName).value, 'Test Local Swing L-R');
  assert.equal(svc('fan').getCharacteristic(C.ConfiguredName).value, 'Test Local Fan');
  const outdoor = cooler({ features: { outdoorTemperature: true } });
  if (outdoor.svc('outdoor')) {
    assert.equal(outdoor.svc('outdoor').getCharacteristic(C.ConfiguredName).value, 'Test Local Out Temp');
  }
  assert.equal(svc('fanAuto').getCharacteristic(C.ConfiguredName).value, 'Test Local Fan Auto');
  assert.equal(svc('fanTurbo').getCharacteristic(C.ConfiguredName).value, 'Test Local Turbo');
});

test('a value asked for shows at once on every tile that carries it, before the appliance reports', async () => {
  const { link, set, svc, C } = cooler({ features: { swingLR: true, fanSpeedSwitches: true } });
  link.autoReport = false; // the appliance has not answered yet
  await set('heaterCooler', C.RotationSpeed, 100);
  assert.equal(svc('fan').getCharacteristic(C.RotationSpeed).value, 100, 'fan tile follows the page');
  assert.equal(svc('fanTurbo').getCharacteristic(C.On).value, true, 'Turbo switch follows');
  assert.equal(svc('fanAuto').getCharacteristic(C.On).value, false);
  await set('fan', C.RotationSpeed, 25);
  assert.equal(svc('heaterCooler').getCharacteristic(C.RotationSpeed).value, 25, 'the page follows the fan tile');
  await set('fan', C.SwingMode, 1);
  assert.equal(svc('fan').getCharacteristic(C.SwingMode).value, 1);
  await set('swingLR', C.On, true);
  assert.equal(svc('swingLR').getCharacteristic(C.On).value, true);
  assert.equal(svc('fan').getCharacteristic(C.SwingMode).value, 1, 'up and down stays on');
  await set('heaterCooler', C.CoolingThresholdTemperature, 20);
  assert.equal(svc('heaterCooler').getCharacteristic(C.HeatingThresholdTemperature).value, 20);
});

test('fan speed dragged to 0 inside the page: Auto, and the tile shows on again at once', async () => {
  const { link, set, svc, C } = cooler();
  link.autoReport = false; // no reading comes to put it right
  await set('heaterCooler', C.RotationSpeed, 50);
  await Promise.all([set('heaterCooler', C.RotationSpeed, 0), set('heaterCooler', C.Active, 0)]);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(svc('heaterCooler').getCharacteristic(C.Active).value, 1, 'shown on, as the unit is');
  assert.ok(!link.sent.some((w) => w.path.join('/') === 'power/vs/0'), 'never switched off');
});

test('switching on from a tile: one command, and the unit keeps its own mode and fan speed', async () => {
  const { link, set, svc, C, handler } = cooler({ on: false });
  const T = C.TargetHeaterCoolerState;
  // What Apple Home sends when the tile is tapped: on, the mode it shows, and a speed of its own.
  await Promise.all([set('heaterCooler', C.Active, 1), set('heaterCooler', T, T.COOL), set('heaterCooler', C.RotationSpeed, 100)]);
  assert.deepEqual(link.sent.map((w) => w.path.join('/')), ['power/vs/0'], 'one beep: power only');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(handler.model.state.fan, 'auto', 'still on Auto, not Turbo');
  assert.equal(svc('heaterCooler').getCharacteristic(C.RotationSpeed).value, 0, 'shown as it is');
  // The fan tile the same way.
  await set('heaterCooler', C.Active, 0);
  const before = link.sent.length;
  await Promise.all([set('fan', C.Active, 1), set('fan', C.RotationSpeed, 100)]);
  assert.deepEqual(link.sent.slice(before).map((w) => w.path.join('/')), ['power/vs/0']);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(svc('fan').getCharacteristic(C.RotationSpeed).value, 0);
});

test('switching on into another mode still sets that mode', async () => {
  const { link, set, C } = cooler({ on: false });
  const T = C.TargetHeaterCoolerState;
  await Promise.all([set('heaterCooler', C.Active, 1), set('heaterCooler', T, T.HEAT)]);
  assert.deepEqual(link.sent.map((w) => w.path.join('/')), ['power/vs/0', 'mode/vs/0']);
});

test('an "inactive" that comes a little after the speed was dragged to 0 does not switch off', async () => {
  const { link, set, svc, C } = cooler();
  await set('heaterCooler', C.RotationSpeed, 50);
  await set('heaterCooler', C.RotationSpeed, 0);
  await new Promise((r) => setTimeout(r, 200)); // Apple Home sends it later when the unit answered slowly
  quietLog.lines.length = 0;
  await set('heaterCooler', C.Active, 0);
  assert.ok(!link.sent.some((w) => w.path.join('/') === 'power/vs/0'), 'never switched off');
  assert.ok(quietLog.lines.some(([, m]) => /sent "off" 0\.\d s after the speed slider reached 0 %: taken as part of that drag/.test(m)),
    'how long after the drag it came is in the log, to set the window on real figures');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(svc('heaterCooler').getCharacteristic(C.Active).value, 1);
  // A real "off" later still switches off.
  await new Promise((r) => setTimeout(r, 10));
  await set('heaterCooler', C.Active, 0);
  assert.ok(link.sent.some((w) => w.path.join('/') === 'power/vs/0'), 'the next off is an off');
});

test('Eve readings sit on the air conditioner tile, either look, and nowhere else', () => {
  const { svc, C, handler, make } = cooler();
  const eve = handler.eve;
  assert.ok(svc('heaterCooler').testCharacteristic(eve.Consumption), 'on the air conditioner tile');
  assert.ok(!svc('fan').testCharacteristic(eve.Consumption), 'not on the fan tile');
  assert.ok(!svc('heaterCooler').testCharacteristic(C.SwingMode), 'and no swing there either');
  const back = make('thermostat');
  assert.ok(back.services.get('thermostat').testCharacteristic(eve.Consumption), 'the thermostat look keeps them on the thermostat, as before');
  assert.ok(!back.services.get('fan').testCharacteristic(eve.Consumption), 'and the fan tile is left clean');
});

test('a tap that arrives as swing while the unit is off switches it on, one command, swing left as it is', async () => {
  const { link, set, svc, C, handler } = cooler({ on: false });
  await set('fan', C.SwingMode, 1);
  assert.deepEqual(link.sent.map((w) => w.path.join('/')), ['power/vs/0'], 'power only: one beep');
  assert.equal(handler.model.state.power, true);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(svc('fan').getCharacteristic(C.SwingMode).value, 0, 'the swing shown as the unit has it');
  // Switched on, the same control is the swing again.
  await set('fan', C.SwingMode, 1);
  assert.equal(handler.model.state.swing, 'vertical');
});

test('air conditioner look without a fan tile: up and down on a switch of its own', async () => {
  const { svc, set, handler, C } = cooler({ features: { fan: false } });
  assert.ok(!svc('heaterCooler').testCharacteristic(C.SwingMode));
  assert.ok(svc('swingUD'), 'Swing U-D switch');
  assert.equal(svc('swingUD').getCharacteristic(C.ConfiguredName).value, 'Test Local Swing U-D');
  await set('swingUD', C.On, true);
  assert.equal(handler.model.state.swing, 'vertical');
});

test('thermostat look: the fan tile keeps its swing as before', async () => {
  const { svc, set, handler, C } = cooler({ style: 'thermostat' });
  assert.ok(!svc('swingUD'));
  await set('fan', C.SwingMode, 1);
  assert.equal(handler.model.state.swing, 'both', 'the first of both/vertical/horizontal, as before');
});

test('a slider stopped between speeds settles on the speed step, the same on the fan tile and the page', async (t) => {
  const saved = AcAccessory.snapMs;
  AcAccessory.snapMs = 30;
  t.after(() => { AcAccessory.snapMs = saved; });
  const { link, set, svc, C } = cooler();
  link.autoReport = false;
  await set('fan', C.RotationSpeed, 37);
  assert.equal(svc('fan').getCharacteristic(C.RotationSpeed).value, 37, 'left alone while the finger may still be on it');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(svc('fan').getCharacteristic(C.RotationSpeed).value, 25);
  assert.equal(svc('heaterCooler').getCharacteristic(C.RotationSpeed).value, 25);
  await set('heaterCooler', C.RotationSpeed, 80);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(svc('heaterCooler').getCharacteristic(C.RotationSpeed).value, 75);
  assert.equal(svc('fan').getCharacteristic(C.RotationSpeed).value, 75);
});

test('a slider dragged over several speeds sends the first and the last, not every step on the way', async () => {
  const { link, set, C } = cooler();
  link.autoReport = false;
  // A slow appliance answering one command at a time, as the real link does.
  const plain = link.send.bind(link);
  let line = Promise.resolve();
  link.send = (writes, { stale } = {}) => {
    const job = line.then(async () => {
      if (stale?.()) { return 'stale'; }
      await new Promise((r) => setTimeout(r, 150));
      return plain(writes);
    });
    line = job.catch(() => {});
    return job;
  };
  const sets = [set('fan', C.RotationSpeed, 30)];
  await new Promise((r) => setTimeout(r, 70));
  sets.push(set('fan', C.RotationSpeed, 55));
  await new Promise((r) => setTimeout(r, 70));
  sets.push(set('fan', C.RotationSpeed, 80));
  await Promise.allSettled(sets);
  await line;
  await new Promise((r) => setTimeout(r, 400));
  const fans = link.sent.filter((w) => w.path.join('/').includes('wind') || w.path.join('/').includes('fan'));
  assert.equal(fans.length, 2, JSON.stringify(fans));
});

test('a slow acknowledgement does not hold the switch; a late refusal puts the real state back', async () => {
  const { link, set, svc, C } = cooler();
  link.autoReport = false;
  const plain = link.send.bind(link);
  let refuse = false;
  link.send = async (writes) => {
    await new Promise((r) => setTimeout(r, 600));
    if (refuse) { throw Object.assign(new Error('refused'), { code: 'refused' }); }
    return plain(writes);
  };
  let started = Date.now();
  await set('fan', C.SwingMode, 1);
  assert.ok(Date.now() - started < 400, 'Apple Home is answered before the unit acknowledges');
  assert.equal(svc('fan').getCharacteristic(C.SwingMode).value, 1);
  await new Promise((r) => setTimeout(r, 700));
  refuse = true;
  started = Date.now();
  await set('fan', C.SwingMode, 0);
  assert.ok(Date.now() - started < 400);
  assert.equal(svc('fan').getCharacteristic(C.SwingMode).value, 0, 'shown at once');
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(svc('fan').getCharacteristic(C.SwingMode).value, 1, 'refused later: back to what the unit has');
});

test('Swing L-R pressed while the unit is off switches it on, one command, and sends no swing', async () => {
  const { link, set, svc, C } = cooler({ on: false, features: { swingLR: true } });
  await set('swingLR', C.On, true);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(link.sent.map((w) => w.path.join('/')), ['power/vs/0']);
  assert.equal(svc('swingLR').getCharacteristic(C.On).value, false, 'the swing is shown as the unit has it');
  link.sent.length = 0;
  await set('swingLR', C.On, true);
  assert.deepEqual(link.sent.map((w) => w.path.join('/')), ['wind/direction/vs/0'], 'once on, the swing is sent');
});

test('the sent line gives the appliance answer time, and the wait for its turn only when there was one', async () => {
  const { timing } = await import('../src/homekit/acAccessory.js');
  assert.equal(timing({ waitMs: 10, answerMs: 700 }, 720), '0.7 s');
  assert.equal(timing({ waitMs: 2000, answerMs: 700 }, 2700), '0.7 s; waited 2.0 s; 2.7 s in all');
  assert.equal(timing({ waitMs: 0, answerMs: 700, checkMs: 3100 }, 3800), '0.7 s; checked 3.1 s; 3.8 s in all');
  assert.equal(timing(undefined, 900), '0.9 s');
});

test('in a row: switch on, drag the speed to 0, then a real off after the window switches off', async (t) => {
  const saved = AcAccessory.dragMs;
  AcAccessory.dragMs = 150;
  t.after(() => { AcAccessory.dragMs = saved; });
  const { link, set, C } = cooler({ on: false });
  await set('heaterCooler', C.Active, 1);
  await set('heaterCooler', C.RotationSpeed, 0);
  await new Promise((r) => setTimeout(r, 250)); // past the window
  link.sent.length = 0;
  await set('heaterCooler', C.Active, 0);
  assert.deepEqual(link.sent.map((w) => [w.path.join('/'), Object.values(w.body)[0]]), [['power/vs/0', 'Off']]);
});

test('options changed while readings keep coming: each tile once, and readings still reach it', async () => {
  const { handler, link, accessory, C } = cooler();
  for (let i = 0; i < 3; i += 1) {
    handler.applyFeatures({ beep: i % 2 === 0 });
    link.report();
  }
  handler.applyFeatures({ beep: true });
  link.report();
  const subtypes = accessory.services.map((s) => s.subtype).filter(Boolean);
  assert.equal(new Set(subtypes).size, subtypes.length, 'no tile twice');
  assert.ok(handler.services.has('beep'));
  link.resources['/power/vs/0']['x.com.samsung.da.power'] = 'Off';
  link.report();
  assert.equal(handler.services.get('heaterCooler').getCharacteristic(C.Active).value, 0, 'the next reading is shown');
});

test('the link drops and comes back: a tap meanwhile fails at once, and the next one after it works', async () => {
  const { link, set, svc, C } = cooler();
  link.setOnline(false);
  const started = Date.now();
  await assert.rejects(set('heaterCooler', C.CoolingThresholdTemperature, 22));
  assert.ok(Date.now() - started < 1000, 'answered at once, not left hanging');
  link.setOnline(true);
  link.report();
  link.sent.length = 0;
  await set('heaterCooler', C.CoolingThresholdTemperature, 22);
  assert.equal(link.sent.length, 1, 'one command, sent');
  assert.equal(svc('heaterCooler').getCharacteristic(C.CoolingThresholdTemperature).value, 22);
});

// ------------------------------------------------------------------ temperature step in Apple Home

function stepped({ increment = '1', unit = 'C' } = {}) {
  const res = structuredClone(wf.resources);
  res['/temperature/control/vs/0'][`${V}increment`] = increment;
  res['/temperature/desired/0'].units = unit;
  res['/temperature/current/0'].units = unit;
  if (unit === 'F') {
    res['/temperature/desired/0'].range = [60, 86];
    res['/temperature/desired/0'].temperature = 75;
    res['/temperature/current/0'].temperature = 80;
  }
  return res;
}
const steps = (svc, C) => [
  svc('thermostat').getCharacteristic(C.TargetTemperature),
  svc('thermostat').getCharacteristic(C.CoolingThresholdTemperature),
  svc('thermostat').getCharacteristic(C.HeatingThresholdTemperature),
].map((c) => c.props.minStep);

test('temperature step: a whole degree as standard; a unit in Celsius that takes half degrees moves 0.5 when chosen', () => {
  const whole = setup({ resources: stepped({ increment: '0.5' }) });
  assert.equal(whole.handler.homeStep, 1, 'nothing chosen: a whole degree');
  assert.deepEqual(steps(whole.svc, whole.C), [1, 1, 1], 'every dial: target and both ends of the range');
  const before = setup({ resources: stepped({ increment: '0.5' }), tempStep: 1 });
  assert.equal(before.handler.homeStep, 1, 'the whole degree saved by an earlier version stays');
  const half = setup({ resources: stepped({ increment: '0.5' }), tempStep: 0.5 });
  assert.equal(half.handler.homeStep, 0.5);
  assert.deepEqual(steps(half.svc, half.C), [0.5, 0.5, 0.5]);
  const page = setup({ resources: stepped({ increment: '0.5' }), tempStep: 0.5, style: 'heaterCooler' });
  assert.equal(page.svc('heaterCooler').getCharacteristic(page.C.CoolingThresholdTemperature).props.minStep, 0.5, 'the air conditioner page too');
});

test('temperature step: chosen while running, applied at once; back to the whole degree the same way', () => {
  const { handler, svc, C } = setup({ resources: stepped({ increment: '0.5' }) });
  handler.applyFeatures({}, { tempStep: 0.5 });
  assert.deepEqual(steps(svc, C), [0.5, 0.5, 0.5]);
  handler.applyFeatures({}, { tempStep: undefined });
  assert.deepEqual(steps(svc, C), [1, 1, 1]);
});

test('temperature step: a unit that takes whole degrees stays at 1 whatever is chosen', () => {
  for (const tempStep of [null, 1, 0.5]) {
    const { handler, svc, C } = setup({ resources: stepped({ increment: '1' }), tempStep });
    assert.equal(handler.homeStep, 1);
    assert.deepEqual(steps(svc, C), [1, 1, 1]);
  }
});

test('temperature step: a unit in Fahrenheit moves 0.5 °C (about 1 °F) whatever is chosen', () => {
  for (const tempStep of [null, 1, 0.5]) {
    const { handler, svc, C } = setup({ resources: stepped({ increment: '1', unit: 'F' }), tempStep });
    assert.equal(handler.homeStep, 0.5);
    assert.deepEqual(steps(svc, C), [0.5, 0.5, 0.5]);
  }
});

test('temperature step: what is sent is a value the unit takes', async () => {
  const half = setup({ resources: stepped({ increment: '0.5' }), tempStep: 0.5 });
  await half.set('thermostat', half.C.TargetTemperature, 22.5);
  assert.equal(half.link.sent.at(-1).body.temperature, 22.5, 'half a degree, as the unit takes');
  const fahrenheit = setup({ resources: stepped({ increment: '1', unit: 'F' }) });
  await fahrenheit.set('thermostat', fahrenheit.C.TargetTemperature, 22.5); // 72.5 °F
  const sent = fahrenheit.link.sent.at(-1).body.temperature;
  assert.ok(Number.isInteger(sent) && sent >= 60 && sent <= 86, `a whole degree Fahrenheit in range, not ${sent}`);
});

test('the climate part is the first part of the accessory, also on one kept from the thermostat style', () => {
  const S = (x) => x.api.hap.Service;
  const order = (accessory) => accessory.services.map((s) => s.subtype ?? 'info');
  // A new accessory: built with the climate part first.
  const fresh = cooler();
  assert.equal(fresh.accessory.services[0].UUID, S(fresh).AccessoryInformation.UUID);
  assert.equal(order(fresh.accessory)[1], 'sl-heaterCooler');

  // One from before the air-conditioner style: its thermostat goes and the new part came last, after the fan.
  const old = cooler({ style: 'thermostat' });
  assert.equal(order(old.accessory)[1], 'sl-thermostat');
  const fan = old.accessory.getServiceById(S(old).Fanv2, 'sl-fan');
  const values = { name: fan.getCharacteristic(old.C.Name).value };
  const before = order(old.accessory).filter((k) => k !== 'sl-thermostat');
  const again = old.make('heaterCooler');
  const after = order(old.accessory);
  assert.equal(after[1], 'sl-heaterCooler', 'first after the information');
  assert.equal(old.accessory.getService(S(old).Thermostat), undefined);
  assert.ok(again.services.get('heaterCooler').isPrimaryService);
  // Nothing else moved, and the parts are the same objects with their values.
  assert.deepEqual(after.filter((k) => k !== 'sl-heaterCooler'), before);
  assert.equal(old.accessory.getServiceById(S(old).Fanv2, 'sl-fan'), fan);
  assert.equal(fan.getCharacteristic(old.C.Name).value, values.name);

  // Built again with nothing to move: the order stays exactly as it is.
  old.make('heaterCooler');
  assert.deepEqual(order(old.accessory), after);
});

test('an air conditioner drawn by another part: known from the numbers the bridge gives, and put right by making the other parts anew', async () => {
  const { IdentifierCache } = await import('../node_modules/@homebridge/hap-nodejs/dist/lib/model/IdentifierCache.js');
  // The bridge as Homebridge runs it: it numbers every part, keeps the numbers, and forgets those of parts that are gone.
  const old = cooler({ style: 'thermostat' });
  const bridge = new old.api.hap.Bridge('Bridge', old.api.hap.uuid.generate('bridge'));
  bridge._identifierCache = new IdentifierCache('0E:00:00:00:00:01');
  bridge._identifierCache.save = () => {};
  bridge.addBridgedAccessory(old.accessory._associatedHAPAccessory);
  const number = () => bridge._assignIDs(bridge._identifierCache);
  const S = old.api.hap.Service;
  const lowest = () => old.accessory.services.filter((s) => s.subtype).sort((a, b) => a.iid - b.iid)[0].subtype;

  assert.equal(old.handler.drawnByAnotherPart, false, 'not known before the bridge has numbered the parts');
  number();
  assert.equal(lowest(), 'sl-thermostat');
  assert.equal(old.handler.drawnByAnotherPart, false);

  // The air-conditioner style chosen later: the climate part is new, numbered after every other part.
  const now = old.make('heaterCooler');
  number();
  assert.equal(old.accessory.services[1].subtype, 'sl-heaterCooler', 'first in order (2.0.6)');
  assert.notEqual(lowest(), 'sl-heaterCooler', 'and still not the lowest-numbered: what the Home app goes by');
  assert.equal(now.drawnByAnotherPart, true);

  // Put right. The bridge renumbers a second after the parts are taken out: here, in the middle of the wait.
  const climate = old.accessory.getServiceById(S.HeaterCooler, 'sl-heaterCooler');
  const climateNumber = climate.iid;
  const before = old.accessory.services.filter((s) => s.subtype).map((s) => s.subtype).sort();
  const fanNumber = old.accessory.getServiceById(S.Fanv2, 'sl-fan').iid;
  const run = now.climateFirst(60);
  await new Promise((r) => { setTimeout(r, 20); });
  assert.deepEqual(old.accessory.services.filter((s) => s.subtype).map((s) => s.subtype), ['sl-heaterCooler'], 'only the climate part meanwhile');
  number();
  const made = await run;
  number();
  assert.ok(made.length >= 5);
  assert.deepEqual(old.accessory.services.filter((s) => s.subtype).map((s) => s.subtype).sort(), before, 'the same parts as before');
  assert.equal(old.accessory.getServiceById(S.HeaterCooler, 'sl-heaterCooler'), climate, 'the climate part is the same one');
  assert.equal(climate.iid, climateNumber, 'with its number');
  assert.ok(old.accessory.getServiceById(S.Fanv2, 'sl-fan').iid > climateNumber, 'the fan is numbered after it now');
  assert.notEqual(old.accessory.getServiceById(S.Fanv2, 'sl-fan').iid, fanNumber);
  assert.equal(lowest(), 'sl-heaterCooler');
  assert.equal(now.drawnByAnotherPart, false);
  assert.ok(climate.isPrimaryService);
  // Nothing to do a second time.
  assert.deepEqual(await now.climateFirst(10), []);
});
