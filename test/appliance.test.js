import assert from 'node:assert/strict';
import test from 'node:test';
import { ApplianceAccessory } from '../src/homekit/applianceAccessory.js';
import { applianceWrites, buildApplianceModel } from '../src/capabilities/appliance.js';
import { describeDevice, familyOf } from '../src/capabilities/index.js';
import { UUID_NAMESPACE } from '../src/settings.js';
import { FakeLink, fixture, makeApi, quietLog } from './support.js';

const V = 'x.com.samsung.da.';
const apply = (resources, write) => {
  const rep = resources[`/${write.path.join('/')}`];
  const items = write.body[`${V}items`];
  if (items) { // a list is changed entry by entry, as the appliance does
    for (const item of items) { Object.assign(rep[`${V}items`].find((x) => x[`${V}id`] === item[`${V}id`]), item); }
    return;
  }
  Object.assign(rep, write.body);
};

function setup(name, kind, { features } = {}) {
  const api = makeApi();
  const f = fixture(name);
  const link = new FakeLink(f.resources, apply);
  const accessory = new api.platformAccessory('Unit', api.hap.uuid.generate(`${UUID_NAMESPACE}${name}`));
  accessory.context.deviceId = f.identity.di;
  accessory.context.resources = structuredClone(f.resources);
  const handler = new ApplianceAccessory({ api, log: quietLog, accessory, link, displayName: 'Unit', features, kind });
  const C = api.hap.Characteristic;
  const S = api.hap.Service;
  const value = (id, char) => handler.services.get(id).getCharacteristic(char).value;
  const set = (id, char, v) => handler.services.get(id).getCharacteristic(char).handleSetRequest(v);
  return { api, link, accessory, handler, C, S, value, set };
}

test('every other kind is read by one reader; the tested kinds keep their own accessory', () => {
  const kinds = { purifier_tower: 'airPurifier', refrigerator_french: 'refrigerator', vacuum_jetbot: 'robotVacuum', oven_wall: 'oven', dehumidifier: 'dehumidifier' };
  for (const [name, kind] of Object.entries(kinds)) {
    const f = fixture(name);
    const d = describeDevice(f.identity, f.resources);
    assert.equal(d.kind, kind);
    assert.equal(d.support, 'experimental', name);
    assert.equal(familyOf(d.kind, d), 'appliance');
    assert.ok(d.features.every((r) => r.trial === r.write), 'every control is marked as a trial');
  }
  for (const [name, family] of [['ac_standard', 'ac'], ['ac_windfree', 'ac'], ['washer_topload', 'laundry']]) {
    const f = fixture(name);
    const d = describeDevice(f.identity, f.resources);
    assert.equal(familyOf(d.kind, d), family, `${name} stays where it was`);
  }
  // Accessories cached by earlier versions carry no family: the kind decides.
  assert.equal(familyOf('airConditioner'), 'ac');
  assert.equal(familyOf('washer'), 'laundry');
  // An appliance that reports nothing the reader knows stays in diagnostics.
  assert.equal(describeDevice({ types: ['oic.d.oven'] }, { '/x/vs/0': {} }).support, 'diagnostics-only');
});

test('air purifier: readings as sensors, power and speed on one tile, commands confirmed by the appliance', async () => {
  const { link, handler, C, S, value, set } = setup('purifier_tower', 'airPurifier');
  const main = handler.services.get('speed');
  assert.equal(main, handler.services.get('power'), 'power rides on the speed tile');
  assert.equal(main.UUID, S.AirPurifier.UUID);
  assert.equal(value('power', C.Active), 1);
  assert.equal(value('speed', C.TargetAirPurifierState), 1, 'Smart is the automatic mode');
  assert.equal(value('airQuality', C.AirQuality), 1);
  assert.equal(value('airQuality', C.PM2_5Density), 5);
  assert.equal(value('filter.hepa', C.FilterLifeLevel), 100);
  assert.equal(handler.services.has('kidsLock'), false, 'extras stay away until asked for');

  await set('speed', C.RotationSpeed, 100);
  assert.deepEqual(link.sent.at(-1), { path: ['mode', 'vs', '0'], body: { [`${V}modes`]: ['Max'] } });
  assert.equal(value('speed', C.TargetAirPurifierState), 0);
  await set('speed', C.RotationSpeed, 25);
  assert.deepEqual(link.sent.at(-1).body, { [`${V}modes`]: ['Sleep'] });
  await set('speed', C.TargetAirPurifierState, 1);
  assert.deepEqual(link.sent.at(-1).body, { [`${V}modes`]: ['Smart'] });
  await set('power', C.Active, 0);
  assert.deepEqual(link.sent.at(-1), { path: ['power', 'vs', '0'], body: { [`${V}power`]: 'Off' } });
  assert.equal(value('power', C.Active), 0);

  // A refused command is a failure, and the tile shows the appliance's own state again.
  link.accept = false;
  await assert.rejects(set('power', C.Active, 1));
  assert.equal(handler.model.parts.find((p) => p.id === 'power').value, false);
});

test('a control switched off in the settings is removed; the readings stay', () => {
  const { handler, S } = setup('purifier_tower', 'airPurifier', { features: { speed: false, power: false, kidsLock: true } });
  assert.equal(handler.services.has('speed'), false);
  assert.equal(handler.services.has('power'), false);
  assert.equal(handler.accessory.getService(S.AirPurifier), undefined);
  assert.ok(handler.services.has('airQuality'));
  assert.ok(handler.services.has('kidsLock'));
});

test('refrigerator: a sensor per zone and per door, in Celsius, and the two boost switches', async () => {
  const { link, handler, C, value, set } = setup('refrigerator_french', 'refrigerator');
  assert.equal(Math.round(value('setpoint.0', C.CurrentTemperature) * 10) / 10, -17.8, 'the freezer reports 0 °F');
  assert.equal(Math.round(value('setpoint.1', C.CurrentTemperature) * 10) / 10, 3.9);
  assert.equal(value('door.0', C.ContactSensorState), 0);
  link.resources['/doors/vs/0'][`${V}items`][1][`${V}openState`] = 'Open';
  link.report();
  assert.equal(value('door.1', C.ContactSensorState), 1);
  await set('boost.freezer', C.On, true);
  assert.deepEqual(link.sent.at(-1), { path: ['refrigeration', 'vs', '0'], body: { [`${V}rapidFreezing`]: 'On' } });
  assert.equal(handler.services.has('power'), false, 'a refrigerator has no power switch');
  // Setting a zone: one tile carries the reading and the setting; the appliance is told in its own unit.
  assert.equal(handler.services.has('temperature.1'), false, 'no second sensor for a zone that has a setting tile');
  await set('setpoint.1', C.TargetTemperature, 3);
  assert.deepEqual(link.sent.at(-1), { path: ['temperatures', 'vs', '0'], body: { [`${V}items`]: [{ [`${V}id`]: '1', [`${V}desired`]: '37' }] } });
  await set('setpoint.0', C.TargetTemperature, -20);
  assert.equal(link.sent.at(-1).body[`${V}items`][0][`${V}desired`], '-4');
});

test('robot vacuum: one switch starts a run and sends it home; the battery is shown', async () => {
  const { link, C, value, set } = setup('vacuum_jetbot', 'robotVacuum');
  assert.equal(value('clean', C.On), false);
  assert.equal(value('battery', C.BatteryLevel), 100);
  await set('clean', C.On, true);
  assert.deepEqual(link.sent.at(-1).body, { [`${V}modes`]: ['Cleaning_Auto'] });
  assert.equal(value('clean', C.On), true, 'shown as asked while the robot gets going');
  await set('clean', C.On, false);
  assert.deepEqual(link.sent.at(-1).body, { [`${V}modes`]: ['Control_Homing'] });
});

test('oven: shown, never commanded', () => {
  const f = fixture('oven_wall');
  const model = buildApplianceModel(f.resources, 'oven');
  assert.equal(model.parts.some((p) => p.control), false, 'not even its temperature can be set from here');
  assert.deepEqual(model.parts.map((p) => p.type).sort(), ['alert', 'door', 'kidsLock', 'running', 'temperature']);
  assert.throws(() => applianceWrites(model.parts.find((p) => p.type === 'running'), true));
});

test('dehumidifier: a fan tile with its speeds, and the room humidity', async () => {
  const { link, handler, C, S, value, set } = setup('dehumidifier', 'dehumidifier');
  assert.equal(handler.services.get('speed').UUID, S.Fanv2.UUID);
  assert.equal(value('humidity', C.CurrentRelativeHumidity), 47);
  assert.equal(value('speed', C.TargetFanState), 1);
  await set('speed', C.RotationSpeed, 100);
  assert.deepEqual(link.sent.at(-1).body, { [`${V}modes`]: ['Max'] });
  assert.equal(value('targetHumidity', C.RelativeHumidityDehumidifierThreshold), 50);
  await set('targetHumidity', C.RelativeHumidityDehumidifierThreshold, 40);
  assert.deepEqual(link.sent.at(-1), { path: ['humidity', 'vs', '0'], body: { [`${V}desiredHumidity`]: '40' } });
});

test('names follow the air conditioners: the name in the settings reaches every tile, a tile renamed in Home is left alone', () => {
  const api = makeApi();
  const f = fixture('refrigerator_french');
  const accessory = new api.platformAccessory('Fridge', api.hap.uuid.generate(`${UUID_NAMESPACE}names`));
  accessory.context.resources = structuredClone(f.resources);
  const C = api.hap.Characteristic;
  const make = (displayName) => new ApplianceAccessory({ api, log: quietLog, accessory, link: new FakeLink(f.resources, apply), displayName, kind: 'refrigerator' });
  const name = (h, id) => h.services.get(id).getCharacteristic(C.ConfiguredName).value;
  const first = make('Fridge');
  assert.equal(name(first, 'setpoint.0'), 'Fridge Freezer');
  assert.equal(name(first, 'door.1'), 'Fridge Door 2');
  assert.equal(name(first, 'boost.fridge'), 'Fridge Power Cool');
  // The owner renames one tile in the Home app, then changes the appliance's name in the settings.
  first.services.get('door.1').updateCharacteristic(C.ConfiguredName, 'Left door');
  const second = make('Kitchen');
  assert.equal(name(second, 'setpoint.0'), 'Kitchen Freezer');
  assert.equal(name(second, 'boost.fridge'), 'Kitchen Power Cool');
  assert.equal(name(second, 'door.1'), 'Left door');
});

test('appliance commands follow the air conditioner rules: held from sending, a quick answer, the last wish wins', async () => {
  const { link, handler, C, value, set } = setup('purifier_tower', 'airPurifier');
  link.autoReport = false;
  const plain = link.send.bind(link);
  let release;
  link.send = (writes) => new Promise((resolve, reject) => { release = () => plain(writes).then(resolve, reject); });
  const started = Date.now();
  await set('speed', C.Active, 0); // a slow appliance: Apple Home is answered while it still acknowledges
  assert.ok(Date.now() - started < 2500, 'answered quickly');
  assert.equal(value('speed', C.Active), 0, 'shown at once');
  link.report(); // a reading taken before the command applied
  assert.equal(value('speed', C.Active), 0, 'held against an older reading');
  release();
  link.send = plain;
  await set('speed', C.Active, 1); // switched on again: sent, and shown
  assert.equal(value('speed', C.Active), 1);
  assert.match(JSON.stringify(link.sent.at(-1)), /"On"/);
  void handler;
});

test('an appliance that is not reachable stays "No Response" after a command to it fails', async () => {
  const { link, handler, C, set } = setup('purifier_tower', 'airPurifier');
  const FAIL = -70402; // SERVICE_COMMUNICATION_FAILURE
  const lead = () => handler.services.get('speed').getCharacteristic(C.Active).statusCode;
  link.setOnline(false);
  assert.equal(lead(), FAIL, 'shown as not responding');
  await assert.rejects(set('speed', C.Active, 0), 'refused at once');
  await new Promise((r) => setTimeout(r, 400)); // the refresh after a failure
  assert.equal(lead(), FAIL, 'still not responding: no older value put back');
  assert.equal(link.sent.length, 0, 'nothing sent');
  link.setOnline(true);
  assert.equal(lead(), 0, 'responding again once it is back');
});

test('an appliance that is not reachable: every tile says "No Response", the temperature setting of a refrigerator included', () => {
  const FAIL = -70402; // SERVICE_COMMUNICATION_FAILURE
  const { link, handler, C } = setup('refrigerator_french', 'refrigerator');
  const code = (id, char) => handler.services.get(id).getCharacteristic(char).statusCode;
  const tiles = [['setpoint.0', C.CurrentTemperature], ['door.1', C.ContactSensorState], ['boost.fridge', C.On]];
  link.setOnline(false);
  for (const [id, char] of tiles) { assert.equal(code(id, char), FAIL, `${id} shown as not responding`); }
  link.setOnline(true);
  for (const [id, char] of tiles) { assert.equal(code(id, char), 0, `${id} responding again`); }
});

test('robot vacuum: only a token the robot lists is sent', () => {
  const f = fixture('vacuum_jetbot');
  const model = buildApplianceModel(f.resources, 'robotVacuum');
  const clean = model.parts.find((p) => p.id === 'clean');
  assert.equal(clean.start, 'Cleaning_Auto');
  assert.equal(clean.stop, 'Control_Homing');
  const res = structuredClone(f.resources);
  res['/mode/vs/0'][`${V}supportedModes`] = ['Cleaning_Spot', 'Cleaning_Stop'];
  const other = buildApplianceModel(res, 'robotVacuum').parts.find((p) => p.id === 'clean');
  assert.deepEqual([other.start, other.stop], ['Cleaning_Spot', 'Cleaning_Stop']);
  assert.match(JSON.stringify(applianceWrites(other, true)), /Cleaning_Spot/);
  res['/mode/vs/0'][`${V}supportedModes`] = ['Control_Homing'];
  assert.equal(buildApplianceModel(res, 'robotVacuum').parts.find((p) => p.id === 'clean').control, false, 'nothing to start with: read only');
});

test('refrigerator with two ice makers, Auto Fill, a Flex Zone and a pantry drawer (issue #4): asked for, then each sent as the appliance has it', async () => {
  const f = fixture('refrigerator_flex');
  const d = describeDevice(f.identity, f.resources);
  const row = (id) => d.features.find((r) => r.id === id);
  for (const id of ['iceMaker.one', 'iceMaker.two', 'autofill', 'zone.flex', 'zone.pantry']) {
    assert.equal(row(id).default, false, `${id} is asked for, so a refrigerator in Apple Home keeps its tiles`);
    assert.equal(row(id).write, true);
    assert.equal(row(id).trial, true);
  }
  assert.equal(row('zone.flex').value, 'Freeze');
  assert.equal(row('boost.fridge').write, true, 'controls are marked as trials in the settings again');
  assert.equal(row('door.0').write, false);

  const quiet = setup('refrigerator_flex', 'refrigerator');
  assert.equal([...quiet.handler.services.keys()].some((k) => /iceMaker|autofill|zone/.test(k)), false);

  const features = { 'iceMaker.one': true, 'iceMaker.two': true, autofill: true, 'zone.flex': true, 'zone.pantry': true };
  const { link, handler, C, value, set, accessory, S } = setup('refrigerator_flex', 'refrigerator', { features });
  const named = (key) => handler.services.get(key).getCharacteristic(C.ConfiguredName).value;
  assert.equal(named('iceMaker.one'), 'Unit Cubed Ice');
  assert.equal(named('iceMaker.two'), 'Unit Ice Bites');
  assert.equal(named('autofill'), 'Unit Auto Fill');
  assert.equal(named('zone.flex:CV_TTYPE_RF9000A_MEAT_FISH'), 'Unit Flex Zone Meat & Fish');
  assert.equal(named('zone.pantry:TTYPE_RF9000A_FRIDGE'), 'Unit Flex Crisper Fridge');
  assert.equal(value('iceMaker.one', C.On), true);
  assert.equal(value('zone.flex:CV_TTYPE_RF9000A_FREEZE', C.On), true);
  assert.equal(value('zone.flex:CV_TTYPE_RF9000A_BEVERAGE', C.On), false);
  assert.equal(accessory.services.filter((s) => s.UUID === S.Switch.UUID).length, 2 + 3 + 5 + 2);

  await set('iceMaker.two', C.On, false);
  assert.deepEqual(link.sent.at(-1), { path: ['icemaker', 'two', 'vs', '0'], body: { [`${V}iceMaker.state`]: 'Off' } });
  await set('autofill', C.On, false);
  assert.deepEqual(link.sent.at(-1), { path: ['autofill', 'vs', '0'], body: { [`${V}autofill`]: 'Off' } });
  // The Flex Zone's setting is written with the flags beside it, as they are.
  await set('zone.flex:CV_TTYPE_RF9000A_MEAT_FISH', C.On, true);
  assert.deepEqual(link.sent.at(-1), { path: ['mode', 'vs', '0'],
    body: { [`${V}modes`]: ['CVN_FLEX_ZONE_18K', 'WATERFILTER_ENABLE', 'ICEMAKER_NIGHTTIME_CTL_OFF', 'CV_TTYPE_RF9000A_MEAT_FISH'] } });
  assert.equal(value('zone.flex:CV_TTYPE_RF9000A_MEAT_FISH', C.On), true);
  assert.equal(value('zone.flex:CV_TTYPE_RF9000A_FREEZE', C.On), false, 'one setting at a time');
  await set('zone.pantry:TTYPE_MEAT_FISH', C.On, true);
  assert.deepEqual(link.sent.at(-1), { path: ['status', 'pantry', 'one', 'vs', '0'], body: { [`${V}mode`]: 'TTYPE_MEAT_FISH' } });
  // Switching the setting in use off sends nothing: one of them is always in use.
  const count = link.sent.length;
  await set('zone.pantry:TTYPE_MEAT_FISH', C.On, false);
  assert.equal(link.sent.length, count);

  // A reading without the Flex Zone's list keeps its switches, and a press then sends nothing.
  delete link.resources['/mode/vs/0'][`${V}supportedOptions`];
  link.report();
  assert.ok(handler.services.has('zone.flex:CV_TTYPE_RF9000A_BEVERAGE'));
  await set('zone.flex:CV_TTYPE_RF9000A_BEVERAGE', C.On, true);
  assert.equal(link.sent.length, count);
});

test('cooktop (issue #6): a sensor for each burner in use, one while any is, and the timer; nothing is sent to it', () => {
  const f = fixture('cooktop');
  const d = describeDevice(f.identity, f.resources);
  assert.equal(d.kind, 'cooktop');
  assert.equal(d.support, 'experimental');
  assert.ok(d.features.every((r) => !r.write), 'shown only');
  const { handler, C, value, S, accessory } = setup('cooktop', 'cooktop');
  assert.equal(value('running', C.OccupancyDetected), 1);
  assert.deepEqual(['burner.0', 'burner.1', 'burner.3', 'burner.4', 'burner.5'].map((id) => value(id, C.OccupancyDetected)), [0, 1, 0, 0, 0]);
  // Named where the owner said each burner sits (this model only).
  assert.deepEqual(['burner.0', 'burner.1', 'burner.3', 'burner.4', 'burner.5'].map((id) => handler.services.get(id).getCharacteristic(C.ConfiguredName).value),
    ['Unit Left Rear', 'Unit Left Front', 'Unit Center', 'Unit Right Rear', 'Unit Right Front']);
  // Another cooktop, or the same one listing other burners, keeps numbers.
  const other = structuredClone(f.resources);
  other['/information/vs/0'][`${V}modelNum`] = 'TP2X_DA-KS-COOKTOP-000009|1|';
  assert.deepEqual(describeDevice(f.identity, other).features.filter((r) => r.type === 'burner').map((r) => r.name),
    ['Burner 1', 'Burner 2', 'Burner 3', 'Burner 4', 'Burner 5']);
  assert.equal(value('timer', C.OccupancyDetected), 0);
  assert.equal(accessory.getService(S.Switch), undefined, 'no switch: a heating appliance is not commanded');
});
