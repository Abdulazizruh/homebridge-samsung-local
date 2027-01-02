import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { describeDevice } from '../src/capabilities/index.js';
import { SamsungLocalPlatform } from '../src/platform.js';
import { HelperClient } from '../src/runtime/helperClient.js';
import { PLATFORM_NAME, PLUGIN_NAME, STORAGE_DIR_NAME, UUID_NAMESPACE } from '../src/settings.js';
import { listSnapshots, pluginPaths, wipePluginData } from '../src/storage.js';
import { DeviceLink, failureText, writeApplied } from '../src/deviceLink.js';

// The engines read the appliance 4 s after a write; the tests need not wait that long.
DeviceLink.refusedTiming = { freshAfterMs: 0, giveUpMs: 300, longestMs: 300 };
import { fixture, fixturePath, here, makeApi, pidAlive, quietLog, tmpDir, waitFor } from './support.js';

const V = 'x.com.samsung.da.';
const DI = fixture('ac_windfree').identity.di;

function helperFactory(devices, extraEnv = {}) {
  return () => new HelperClient({
    command: process.execPath,
    args: [path.join(here, 'fakeHelper.js')],
    env: { FAKE_DEVICES: JSON.stringify(devices), FAKE_POLL_MS: '60', ...extraEnv },
    restartDelaysMs: [100],
    log: quietLog,
  });
}

async function boot({ storage = tmpDir(), devices, config, cached = [], overrides = {} }) {
  const api = makeApi(storage);
  // The tests written for the thermostat tile keep it; the default choice has tests of its own.
  const platform = new SamsungLocalPlatform(quietLog, { platform: PLATFORM_NAME, acStyle: 'thermostat', ...config }, api,
    { createHelper: helperFactory(devices), startGapMs: 0, startSettleMs: 0, ...overrides });
  cached.forEach((a) => platform.configureAccessory(a));
  await platform.start();
  return { api, platform, storage };
}

const ac = (host, extra = {}) => ({ host, fixture: fixturePath('ac_windfree'), ...extra });
const online = (platform, id = DI) => waitFor(() => platform.devices.get(id)?.link.online && platform.devices.get(id).link.resources);

test('discovery to accessory: one accessory, named as typed, own namespace', async (t) => {
  const { api, platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', name: 'Majlis AC' }] } });
  t.after(() => platform.stop());
  await waitFor(() => api.registered.length === 1);
  const { accessory, plugin, platform: platformName } = api.registered[0];
  assert.equal(accessory.displayName, 'Majlis AC');
  assert.deepEqual([plugin, platformName], [PLUGIN_NAME, PLATFORM_NAME]);
  assert.equal(accessory.UUID, api.hap.uuid.generate(UUID_NAMESPACE + DI));
  assert.equal(accessory.context.deviceId, DI);
  await online(platform);
});

test('independence: names, ids and storage never overlap the existing plugin', () => {
  assert.notEqual(PLUGIN_NAME, 'homebridge-smartthings-oauth');
  assert.ok(!['HomeBridgeSmartThings', 'SmartThings', 'smartthings'].includes(PLATFORM_NAME));
  const api = makeApi();
  // The old plugin seeds UUIDs with the bare SmartThings device id.
  assert.notEqual(api.hap.uuid.generate(UUID_NAMESPACE + DI), api.hap.uuid.generate(DI));
  const paths = pluginPaths('/homebridge');
  for (const p of Object.values(paths)) {
    assert.ok(p.startsWith(`/homebridge/${STORAGE_DIR_NAME}`), p);
  }
});

test('commands reach the appliance and its new state comes back', async (t) => {
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI }] } });
  t.after(() => platform.stop());
  // id is configured but nothing is cached yet: the accessory appears on first contact.
  await online(platform);
  const { handler, link } = platform.devices.get(DI);
  const C = platform.api.hap.Characteristic;
  await handler.services.get('fanTurbo').getCharacteristic(C.On).handleSetRequest(true);
  await waitFor(() => link.resources['/wind/strength/vs/0'][`${V}modes`] === '4');
  assert.equal(handler.model.state.fan, 'turbo');
});

test('external change and refusal through the real helper protocol', async (t) => {
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  t.after(() => platform.stop());
  await online(platform);
  const { handler } = platform.devices.get(DI);
  const C = platform.api.hap.Characteristic;
  await platform.helper.request('sim', { key: DI, action: 'remote', path: ['mode', 'convenient', 'vs', '0'], body: { [`${V}modes`]: 'Quiet' } });
  await waitFor(() => handler.services.get('quiet').getCharacteristic(C.On).value === true);
  await platform.helper.request('sim', { key: DI, action: 'refuse', value: true });
  await assert.rejects(() => handler.services.get('windFree').getCharacteristic(C.On).handleSetRequest(true));
  assert.equal(handler.services.get('quiet').getCharacteristic(C.On).value, true);
});

test('a late acknowledgement does not hold Apple Home: quick reply, value kept, write still lands', async (t) => {
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  t.after(() => platform.stop());
  await online(platform);
  const { handler, link } = platform.devices.get(DI);
  const C = platform.api.hap.Characteristic;
  await platform.helper.request('sim', { key: DI, action: 'delay', value: 2200 });
  const started = Date.now();
  await handler.services.get('fanTurbo').getCharacteristic(C.On).handleSetRequest(true);
  assert.ok(Date.now() - started < 1900, 'HomeKit is answered before the appliance acknowledges');
  assert.equal(handler.services.get('fanTurbo').getCharacteristic(C.On).value, true);
  await waitFor(() => link.resources['/wind/strength/vs/0'][`${V}modes`] === '4', 6000);
  // The slow acknowledgement is measured and offered to the settings page.
  assert.ok(link.commandMs >= 2000, `measured ${link.commandMs} ms`);
});

test('a 4.00 answer to a correct command is asked once more and then succeeds', async (t) => {
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  t.after(() => platform.stop());
  await online(platform);
  const { handler, link } = platform.devices.get(DI);
  const C = platform.api.hap.Characteristic;
  const retried = [];
  link.on('retried', (path, accepted) => retried.push([path, accepted]));
  await platform.helper.request('sim', { key: DI, action: 'refuse', value: 'once' });
  // Whichever way the unit is, ask for the opposite so a power command is really sent.
  const wasOn = handler.model.state.power;
  const fan = handler.services.get('fan').getCharacteristic(C.Active);
  const target = handler.services.get('thermostat').getCharacteristic(C.TargetHeatingCoolingState);
  await (wasOn ? target.handleSetRequest(C.TargetHeatingCoolingState.OFF) : fan.handleSetRequest(1));
  await waitFor(() => retried.length === 1, 4000);
  assert.deepEqual(retried, [['power/vs/0', true]]);
  await waitFor(() => handler.model.state.power === !wasOn, 4000);
});

test('a 4.00 answer to a command the appliance carried out is not sent again (one beep, not two)', async (t) => {
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  t.after(() => platform.stop());
  await online(platform);
  const { handler, link } = platform.devices.get(DI);
  const C = platform.api.hap.Characteristic;
  const retried = [];
  const confirmed = [];
  link.on('retried', (path) => retried.push(path));
  link.on('confirmed', (path) => confirmed.push(path));
  const before = (await platform.helper.request('sim', { key: DI, action: 'writes' })).writes;
  await platform.helper.request('sim', { key: DI, action: 'refuse', value: 'once-done' });
  const wasOn = handler.model.state.power;
  const fan = handler.services.get('fan').getCharacteristic(C.Active);
  const target = handler.services.get('thermostat').getCharacteristic(C.TargetHeatingCoolingState);
  await (wasOn ? target.handleSetRequest(C.TargetHeatingCoolingState.OFF) : fan.handleSetRequest(1));
  await waitFor(() => confirmed.length === 1, 4000);
  await waitFor(() => handler.model.state.power === !wasOn, 4000);
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(confirmed, ['power/vs/0']);
  assert.deepEqual(retried, []);
  const powerWrites = (await platform.helper.request('sim', { key: DI, action: 'writes' })).writes - before;
  assert.equal(powerWrites, 1);
});

test('whether a write shows in the state: plain values, lists and unknown shapes', () => {
  const w = (body) => ({ path: ['mode', 'vs', '0'], body });
  const res = { '/mode/vs/0': { modes: ['Cool'], options: ['Comode_Off', 'Sleep_0'], n: 22 } };
  assert.equal(writeApplied(res, w({ n: '22' })), true);
  assert.equal(writeApplied(res, w({ n: 23 })), false);
  assert.equal(writeApplied(res, w({ options: ['Sleep_0'] })), true);
  assert.equal(writeApplied(res, w({ options: ['Sleep_1'] })), false);
  assert.equal(writeApplied(res, w({ other: 1 })), false);
  assert.equal(writeApplied(res, w({})), false);
  assert.equal(writeApplied(null, w({ n: 22 })), false);
  assert.equal(writeApplied(res, { path: ['power', 'vs', '0'], body: { n: 22 } }), false);
});

test('a late refusal puts the tile back to the real state', async (t) => {
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  t.after(() => platform.stop());
  await online(platform);
  const { handler } = platform.devices.get(DI);
  const C = platform.api.hap.Characteristic;
  const windFree = handler.services.get('windFree').getCharacteristic(C.On);
  const before = windFree.value;
  await platform.helper.request('sim', { key: DI, action: 'delay', value: 1800 });
  await platform.helper.request('sim', { key: DI, action: 'refuse', value: true });
  await windFree.handleSetRequest(!before);
  await new Promise((r) => { setTimeout(r, 1200); });
  await waitFor(() => windFree.value === before, 4000);
});

test('connection loss and recovery: accessory stays, state resumes', async (t) => {
  const { api, platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  t.after(() => platform.stop());
  await online(platform);
  const { link } = platform.devices.get(DI);
  await platform.helper.request('sim', { key: DI, action: 'offline' });
  await waitFor(() => link.online === false);
  assert.equal(api.unregistered.length, 0);
  assert.equal(listSnapshots(platform.paths)[0].online, false);
  await platform.helper.request('sim', { key: DI, action: 'online' });
  await waitFor(() => link.online === true);
});

test('helper crash: restarted automatically and devices are reopened', async (t) => {
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  t.after(() => platform.stop());
  await online(platform);
  const { link } = platform.devices.get(DI);
  const firstPid = platform.helper.child.pid;
  process.kill(firstPid, 'SIGKILL');
  await waitFor(() => link.online === false);
  await waitFor(() => link.online === true && platform.helper.child && platform.helper.child.pid !== firstPid);
});

test('restart while the appliance is offline: restored from cache, not removed', async (t) => {
  const storage = tmpDir();
  const first = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI, name: 'Bedroom' }] } });
  await online(first.platform);
  const cachedAccessory = first.api.registered[0].accessory;
  await first.platform.stop();

  const second = await boot({ storage, devices: [ac('10.0.0.5', { reachable: false })],
    config: { devices: [{ host: '10.0.0.5', id: DI, name: 'Bedroom' }] }, cached: [cachedAccessory] });
  t.after(() => second.platform.stop());
  const device = second.platform.devices.get(DI);
  assert.ok(device, 'accessory restored without contacting the appliance');
  assert.equal(second.api.registered.length, 0, 'no duplicate registration');
  assert.equal(second.api.unregistered.length, 0, 'not removed while unreachable');
  assert.ok(device.handler.services.has('windFree'), 'services rebuilt from the cached reading');
  const C = second.api.hap.Characteristic;
  await assert.rejects(() => device.handler.services.get('thermostat').getCharacteristic(C.CurrentTemperature).handleGetRequest());
  // When it comes back it simply resumes.
  await second.platform.helper.request('sim', { host: '10.0.0.5', action: 'online' });
  await waitFor(() => device.link.online === true);
});

test('IP change: same appliance on a new address keeps one accessory', async (t) => {
  const storage = tmpDir();
  const first = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI }] } });
  await online(first.platform);
  const cachedAccessory = first.api.registered[0].accessory;
  await first.platform.stop();

  const second = await boot({ storage, devices: [ac('10.0.0.99')], config: { devices: [{ host: '10.0.0.99', id: DI }] }, cached: [cachedAccessory] });
  t.after(() => second.platform.stop());
  await online(second.platform);
  assert.equal(second.api.registered.length, 0);
  assert.equal(second.platform.devices.size, 1);
  assert.equal(second.platform.devices.get(DI).accessory.UUID, cachedAccessory.UUID);
});

test('wrong appliance at a known address is refused, not adopted', async (t) => {
  const storage = tmpDir();
  const first = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI }] } });
  await online(first.platform);
  const cachedAccessory = first.api.registered[0].accessory;
  await first.platform.stop();
  const other = { host: '10.0.0.5', fixture: fixturePath('ac_standard') }; // a different di now holds the address
  const second = await boot({ storage, devices: [other], config: { devices: [{ host: '10.0.0.5', id: DI }] }, cached: [cachedAccessory] });
  t.after(() => second.platform.stop());
  const { link } = second.platform.devices.get(DI);
  await waitFor(() => link.lastError?.code === 'identity_mismatch');
  assert.equal(link.online, false);
  assert.equal(second.platform.devices.size, 1);
});

test('two addresses for one appliance do not create a duplicate', async (t) => {
  const devices = [ac('10.0.0.5'), ac('10.0.0.6')];
  const { api, platform } = await boot({ devices, config: { devices: [{ host: '10.0.0.5' }, { host: '10.0.0.6' }] } });
  t.after(() => platform.stop());
  await online(platform);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(api.registered.length, 1);
});

test('removing an appliance from the settings removes only that accessory', async (t) => {
  const storage = tmpDir();
  const first = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI }] } });
  await online(first.platform);
  const cachedAccessory = first.api.registered[0].accessory;
  await first.platform.stop();
  const second = await boot({ storage, devices: [], config: { devices: [] }, cached: [cachedAccessory] });
  t.after(() => second.platform.stop());
  assert.deepEqual(second.api.unregistered.map((a) => a.UUID), [cachedAccessory.UUID]);
});

test('shutdown: the helper process is gone, nothing keeps running', async () => {
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  await online(platform);
  const pid = platform.helper.child.pid;
  assert.ok(pidAlive(pid));
  await platform.stop();
  await waitFor(() => !pidAlive(pid), 3000);
  assert.equal(platform.helper, null);
});

test('non air-conditioner: listed for diagnostics, no accessory invented', async (t) => {
  const tvFixture = path.join(tmpDir(), 'tv.json');
  fs.writeFileSync(tvFixture, JSON.stringify({ identity: { di: 'tv-1', types: ['oic.d.tv'] }, resources: { '/sec/tv/deviceinfo': {} } }));
  const { api, platform } = await boot({ devices: [{ host: '10.0.0.7', fixture: tvFixture }], config: { devices: [{ host: '10.0.0.7' }] } });
  t.after(() => platform.stop());
  await waitFor(() => listSnapshots(platform.paths).length === 1);
  assert.equal(api.registered.length, 0);
});

test('wipe and reinstall: only this plugin\'s folder is touched', async () => {
  const storage = tmpDir();
  // Files that belong to Homebridge and to the existing plugin.
  fs.mkdirSync(path.join(storage, 'accessories'), { recursive: true });
  fs.mkdirSync(path.join(storage, 'persist'), { recursive: true });
  const foreign = {
    'config.json': '{"platforms":[{"platform":"HomeBridgeSmartThings"}]}',
    'accessories/cachedAccessories': '[{"plugin":"homebridge-smartthings-oauth","displayName":"Majlis AC"}]',
    'persist/AccessoryInfo.0E1234.json': '{}',
    'smartthings-oauth-tokens.json': '{"token":"keep-me"}',
  };
  for (const [name, text] of Object.entries(foreign)) {
    fs.writeFileSync(path.join(storage, name), text);
  }
  const first = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  await online(first.platform);
  await first.platform.stop();
  assert.ok(fs.existsSync(path.join(storage, STORAGE_DIR_NAME, 'state')));

  assert.deepEqual(wipePluginData(storage), [STORAGE_DIR_NAME]);
  assert.ok(!fs.existsSync(path.join(storage, STORAGE_DIR_NAME)));
  for (const [name, text] of Object.entries(foreign)) {
    assert.equal(fs.readFileSync(path.join(storage, name), 'utf8'), text, name);
  }
  assert.deepEqual(wipePluginData(storage), [], 'wiping twice is harmless');

  // "Reinstall": a fresh start on the wiped storage works again.
  const again = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  await online(again.platform);
  await again.platform.stop();
});

test('renaming in the settings renames the existing accessory, without a duplicate', async (t) => {
  const storage = tmpDir();
  const first = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI, name: 'Bedroom AC Local' }] } });
  await online(first.platform);
  const cachedAccessory = first.api.registered[0].accessory;
  await first.platform.stop();
  const second = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI, name: 'Bedroom AC' }] }, cached: [cachedAccessory] });
  t.after(() => second.platform.stop());
  await online(second.platform);
  assert.equal(second.api.registered.length, 0);
  assert.equal(cachedAccessory.displayName, 'Bedroom AC');
  const C = second.api.hap.Characteristic;
  assert.equal(second.platform.devices.get(DI).handler.services.get('thermostat').getCharacteristic(C.ConfiguredName).value, 'Bedroom AC');
});

test('a name given in the Home app survives restarts and settings changes', async (t) => {
  const storage = tmpDir();
  const first = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI, name: 'Bedroom AC Local' }] } });
  await online(first.platform);
  const cachedAccessory = first.api.registered[0].accessory;
  const C = first.api.hap.Characteristic;
  // What the Home app does when the user renames the tile.
  first.platform.devices.get(DI).handler.services.get('thermostat').getCharacteristic(C.ConfiguredName).updateValue('غرفة النوم');
  await first.platform.stop();
  for (const name of ['Bedroom AC Local', 'Bedroom AC', 'Something else']) {
    const next = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI, name }] }, cached: [cachedAccessory] });
    await online(next.platform);
    assert.equal(next.platform.devices.get(DI).handler.services.get('thermostat').getCharacteristic(C.ConfiguredName).value, 'غرفة النوم', name);
    await next.platform.stop();
  }
});

test('every part is named after its appliance; tiles from earlier versions follow unless renamed in the Home app', async (t) => {
  const storage = tmpDir();
  const first = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI, name: 'Bedroom AC' }] } });
  await online(first.platform);
  const cachedAccessory = first.api.registered[0].accessory;
  const C = first.api.hap.Characteristic;
  const name = (platform, key) => platform.devices.get(DI).handler.services.get(key).getCharacteristic(C.ConfiguredName).value;
  assert.equal(name(first.platform, 'thermostat'), 'Bedroom AC');
  assert.equal(name(first.platform, 'fan'), 'Bedroom AC Fan');
  assert.equal(name(first.platform, 'fast'), 'Bedroom AC Fast');
  assert.equal(name(first.platform, 'humidity'), 'Bedroom AC Humidity');
  assert.equal(name(first.platform, 'light'), 'Bedroom AC Light Display');
  // Rewind to what an earlier version left behind: bare names, no record.
  const services = first.platform.devices.get(DI).handler.services;
  services.get('fan').getCharacteristic(C.ConfiguredName).updateValue('Fan');
  services.get('light').getCharacteristic(C.ConfiguredName).updateValue('Display Light');
  services.get('fast').getCharacteristic(C.ConfiguredName).updateValue('تبريد سريع'); // typed in the Home app
  delete cachedAccessory.context.appliedNames;
  await first.platform.stop();

  const second = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI, name: 'Bedroom AC' }] }, cached: [cachedAccessory] });
  await online(second.platform);
  assert.equal(name(second.platform, 'fan'), 'Bedroom AC Fan');
  assert.equal(name(second.platform, 'light'), 'Bedroom AC Light Display');
  assert.equal(name(second.platform, 'fast'), 'تبريد سريع');
  await second.platform.stop();

  // Renaming the appliance in the settings carries the untouched parts along.
  const third = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI, name: 'Guest AC' }] }, cached: [cachedAccessory] });
  t.after(() => third.platform.stop());
  await online(third.platform);
  assert.equal(name(third.platform, 'thermostat'), 'Guest AC');
  assert.equal(name(third.platform, 'fan'), 'Guest AC Fan');
  assert.equal(name(third.platform, 'fast'), 'تبريد سريع');
});

test('an appliance that moves to a new address is followed, and found there again after a restart', async (t) => {
  const storage = tmpDir();
  const config = { devices: [{ host: '10.0.0.5', id: DI, name: 'Bedroom AC' }] };
  const first = await boot({ storage, devices: [ac('10.0.0.5')], config });
  await online(first.platform);
  const cachedAccessory = first.api.registered[0].accessory;
  await first.platform.helper.request('sim', { key: DI, action: 'move', to: '10.0.0.9', follow: true, mac: 'aa:bb:cc:00:4f:2a' });
  await waitFor(() => first.platform.devices.get(DI).link.host === '10.0.0.9' && first.platform.devices.get(DI).link.online);
  const saved = JSON.parse(fs.readFileSync(path.join(storage, STORAGE_DIR_NAME, 'addresses.json'), 'utf8'));
  // The port is remembered with the address, so the next start skips the search.
  assert.deepEqual({ ...saved[DI], port: undefined }, { configHost: '10.0.0.5', host: '10.0.0.9', mac: 'aa:bb:cc:00:4f:2a', port: undefined });
  assert.ok('port' in saved[DI]);
  assert.equal(first.api.registered.length, 1, 'same accessory, no duplicate');
  await first.platform.stop();

  // Restart with the settings unchanged: it connects straight to the new address.
  const second = await boot({ storage, devices: [ac('10.0.0.9')], config, cached: [cachedAccessory] });
  await online(second.platform);
  assert.equal(second.platform.devices.get(DI).link.host, '10.0.0.9');
  await second.platform.stop();

  // An address typed in the settings afterwards wins over the remembered one.
  const third = await boot({ storage, devices: [ac('10.0.0.20')], config: { devices: [{ host: '10.0.0.20', id: DI, name: 'Bedroom AC' }] }, cached: [cachedAccessory] });
  t.after(() => third.platform.stop());
  await online(third.platform);
  assert.equal(third.platform.devices.get(DI).link.host, '10.0.0.20');
});

test('washer: read-only tile with time remaining, and a sensor when the cycle ends', async (t) => {
  const W = fixture('washer_topload').identity.di;
  const { api, platform } = await boot({ devices: [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }], config: { devices: [{ host: '10.0.0.9', name: 'Washer', cycleStyle: 'valve' }] } });
  t.after(() => platform.stop());
  await online(platform, W);
  assert.equal(api.registered.length, 1);
  const { handler } = platform.devices.get(W);
  const C = platform.api.hap.Characteristic;
  const valve = handler.services.get('cycle');
  const done = handler.services.get('finished');
  assert.equal(valve.getCharacteristic(C.ConfiguredName).value, 'Washer');
  assert.equal(done.getCharacteristic(C.ConfiguredName).value, 'Washer Finished');
  // Idle: off, no countdown (57 minutes is only the length of the selected course), no negative power.
  assert.equal(valve.getCharacteristic(C.Active).value, 0);
  assert.equal(valve.getCharacteristic(C.RemainingDuration).value, 0);
  assert.equal(valve.getCharacteristic(handler.eve.Consumption).value, 0);
  assert.equal(valve.getCharacteristic(handler.eve.TotalConsumption).value, 1190.4);
  assert.equal(done.getCharacteristic(C.OccupancyDetected).value, 0);

  const state = (body) => platform.helper.request('sim', { key: W, action: 'remote', path: ['operational', 'state', 'vs', '0'], body });
  await state({ [`${V}state`]: 'Run', [`${V}progress`]: 'Wash', [`${V}remainingTime`]: '00:41:00' });
  await waitFor(() => valve.getCharacteristic(C.InUse).value === 1);
  assert.equal(valve.getCharacteristic(C.Active).value, 1);
  assert.equal(valve.getCharacteristic(C.RemainingDuration).value, 41 * 60);
  assert.equal(valve.getCharacteristic(C.SetDuration).value, 41 * 60);

  // Tapping the tile changes nothing at the appliance and the tile shows the truth again.
  await valve.getCharacteristic(C.Active).handleSetRequest(0);
  await waitFor(() => valve.getCharacteristic(C.Active).value === 1);

  await state({ [`${V}state`]: 'Ready', [`${V}progress`]: 'None', [`${V}remainingTime`]: '00:57:00' });
  await waitFor(() => done.getCharacteristic(C.OccupancyDetected).value === 1);
  assert.equal(valve.getCharacteristic(C.Active).value, 0);
  assert.equal(valve.getCharacteristic(C.RemainingDuration).value, 0);
});

test('washer with a second compartment (FlexWash): its own read-only accessory, following its own cycle; kept after a restart', async (t) => {
  const W = fixture('washer_topload').identity.di;
  const flex = structuredClone(fixture('washer_topload'));
  flex.resources['/device/1/operational/state/vs/1'] = {
    [`${V}state`]: 'Ready', [`${V}progress`]: 'None', [`${V}remainingTime`]: '00:30:00',
    [`${V}supportedProgress`]: ['None', 'Wash', 'Rinse', 'Spin', 'Finish'],
  };
  const file = path.join(tmpDir(), 'washer_flex.json');
  fs.writeFileSync(file, JSON.stringify(flex));
  const storage = tmpDir();
  const devices = [{ host: '10.0.0.9', fixture: file }];
  const config = { devices: [{ host: '10.0.0.9', id: W, name: 'Washer', cycleStyle: 'valve', features: { ctlRun: true } }] };
  const { api, platform } = await boot({ storage, devices, config });
  await online(platform, W);
  await waitFor(() => api.registered.length >= 2 && platform.devices.get(W).top);
  const { handler, top } = platform.devices.get(W);
  const C = platform.api.hap.Characteristic;
  assert.equal(top.accessory.displayName, 'Washer Top');
  assert.equal(top.accessory.context.groupOf, W);
  assert.ok(api.registered.some((r) => r.accessory === top.accessory));
  const valve = top.handler.services.get('cycle');
  assert.equal(valve.getCharacteristic(C.ConfiguredName).value, 'Washer Top');
  // Read only: the control the owner ticked for the washer is not on its top drum, nor are its energy readings.
  assert.ok(handler.services.has('ctlRun'));
  assert.ok(![...top.handler.services.keys()].some((k) => k.startsWith('ctl')));
  assert.ok(!valve.testCharacteristic(top.handler.eve.Consumption));

  // The top drum runs; the main drum stays idle.
  await platform.helper.request('sim', { key: W, action: 'remote', path: ['device', '1', 'operational', 'state', 'vs', '1'],
    body: { [`${V}state`]: 'Run', [`${V}progress`]: 'Spin', [`${V}remainingTime`]: '00:12:00' } });
  await waitFor(() => valve.getCharacteristic(C.InUse).value === 1);
  assert.equal(valve.getCharacteristic(C.RemainingDuration).value, 12 * 60);
  assert.equal(handler.services.get('cycle').getCharacteristic(C.Active).value, 0);
  await platform.stop();

  // After a restart the same accessory is used again, not a second one.
  const cached = [platform.devices.get(W).accessory, top.accessory];
  const again = await boot({ storage, devices, config, cached });
  t.after(() => again.platform.stop());
  await online(again.platform, W);
  await waitFor(() => again.platform.devices.get(W).top);
  assert.equal(again.platform.devices.get(W).top.accessory, top.accessory);
});

test('washer finished notice: a model that says "Finish" is believed; a cancelled cycle and a restart give no notice', async (t) => {
  const W = fixture('washer_topload').identity.di;
  const storage = tmpDir();
  const devices = [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }];
  const config = { devices: [{ host: '10.0.0.9', id: W, name: 'Washer' }] };
  const first = await boot({ storage, devices, config });
  await online(first.platform, W);
  const { handler, accessory } = first.platform.devices.get(W);
  const C = first.platform.api.hap.Characteristic;
  const done = handler.services.get('finished').getCharacteristic(C.OccupancyDetected);
  const state = (platform, body) => platform.helper.request('sim', { key: W, action: 'remote', path: ['operational', 'state', 'vs', '0'], body });
  const run = { [`${V}state`]: 'Run', [`${V}progress`]: 'Wash', [`${V}remainingTime`]: '00:41:00' };
  const ready = { [`${V}state`]: 'Ready', [`${V}progress`]: 'None', [`${V}remainingTime`]: '00:57:00' };
  const finish = { [`${V}state`]: 'Finish', [`${V}progress`]: 'Finish', [`${V}remainingTime`]: '00:00:00' };

  // A complete cycle: the appliance says Finish.
  await state(first.platform, run);
  await waitFor(() => accessory.context.washerSeen?.inCycle === true);
  await state(first.platform, finish);
  await waitFor(() => done.value === 1);
  assert.equal(accessory.context.sendsFinish, true);

  // A cancelled cycle on the same washer: Run, then straight back to Ready.
  await state(first.platform, run);
  await waitFor(() => done.value === 0);
  await state(first.platform, ready);
  await waitFor(() => accessory.context.washerSeen?.inCycle === false);
  assert.equal(done.value, 0);

  // Left showing Finish, then the bridge restarts: the notice is not given again.
  await state(first.platform, run);
  await waitFor(() => accessory.context.washerSeen?.inCycle === true);
  await state(first.platform, finish);
  await waitFor(() => done.value === 1);
  await first.platform.stop();
  // After the restart the washer still shows Finish.
  const still = structuredClone(fixture('washer_topload'));
  Object.assign(still.resources['/operational/state/vs/0'], finish);
  const stillFile = path.join(tmpDir(), 'washer_finish.json');
  fs.writeFileSync(stillFile, JSON.stringify(still));
  const second = await boot({ storage, devices: [{ host: '10.0.0.9', fixture: stillFile }], cached: [accessory], config });
  t.after(() => second.platform.stop());
  await online(second.platform, W);
  const again = second.platform.devices.get(W).handler.services.get('finished').getCharacteristic(C.OccupancyDetected);
  await new Promise((r) => { setTimeout(r, 400); });
  assert.equal(second.platform.devices.get(W).handler.model.state.finished, true);
  assert.equal(again.value, 0);
});

test('a failed helper start is retried on its own; appliances connect once it works', async (t) => {
  const api = makeApi(tmpDir());
  let starts = 0;
  const good = helperFactory([ac('10.0.0.5')]);
  const platform = new SamsungLocalPlatform(quietLog, { platform: PLATFORM_NAME, devices: [{ host: '10.0.0.5' }] }, api, {
    startGapMs: 0,
    startSettleMs: 0,
    helperRetryMs: [80],
    createHelper: (paths) => {
      starts += 1;
      if (starts === 1) { throw Object.assign(new Error('Could not download the Python packages.'), { code: 'pip' }); }
      return good(paths);
    },
  });
  t.after(() => platform.stop());
  await platform.start();
  assert.equal(platform.devices.size, 0);
  await online(platform);
  assert.equal(starts, 2);
});

test('readings file: unchanged readings are not written again and again', async (t) => {
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  t.after(() => platform.stop());
  await online(platform);
  const file = path.join(platform.paths.state, fs.readdirSync(platform.paths.state)[0]);
  await waitFor(() => fs.existsSync(file));
  const first = fs.statSync(file).mtimeMs;
  // The simulated appliance reports every 60 ms; ten identical reports later the file is untouched.
  await new Promise((r) => { setTimeout(r, 700); });
  assert.equal(fs.statSync(file).mtimeMs, first);
});

test('readings file: a change the page shows is written soon, but at most once a minute', async (t) => {
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  t.after(() => platform.stop());
  await online(platform);
  const file = path.join(platform.paths.state, fs.readdirSync(platform.paths.state)[0]);
  await waitFor(() => fs.existsSync(file));
  const power = () => JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')).resources?.['/power/vs/0'] ?? null);
  const before = power();
  const turn = (v) => platform.helper.request('sim', { key: DI, action: 'remote', path: ['power', 'vs', '0'], body: { [`${V}power`]: v } });
  await turn(before.includes('"On"') ? 'Off' : 'On');
  await new Promise((r) => { setTimeout(r, 4000); });
  assert.equal(power(), before, 'written a moment ago: the change waits for the minute');
  platform.snapshots.get(DI).writtenAt = Date.now() - 61_000; // the minute is over
  await turn(before.includes('"On"') ? 'On' : 'Off');
  await turn(before.includes('"On"') ? 'Off' : 'On');
  await waitFor(() => power() !== before, 6000);
});

test('readings: the Wi-Fi signal and water used drift; they do not count as a change the page shows', async () => {
  const { headline } = await import('../src/platform.js');
  const r = (rssi, water) => ({ '/power/vs/0': { p: 'On' }, '/wirelessinfo/vs/0': { rssi }, '/water/consumption/vs/0': { w: water } });
  assert.equal(headline(r(-60, 10)), headline(r(-71, 12)));
});

test('washer options: a part switched off in the settings is removed, energy moves to the part that stays', async (t) => {
  const W = fixture('washer_topload').identity.di;
  const storage = tmpDir();
  const devices = [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }];
  const first = await boot({ storage, devices, config: { devices: [{ host: '10.0.0.9', id: W, name: 'Washer' }] } });
  await online(first.platform, W);
  const accessory = first.api.registered[0].accessory;
  await first.platform.stop();
  const second = await boot({ storage, devices, cached: [accessory], config: { devices: [{ host: '10.0.0.9', id: W, name: 'Washer', features: { cycleTile: false } }] } });
  t.after(() => second.platform.stop());
  await online(second.platform, W);
  const { handler } = second.platform.devices.get(W);
  const S = second.api.hap.Service;
  assert.equal(accessory.getServiceById(S.Valve, 'cycle'), undefined);
  const done = handler.services.get('finished');
  assert.ok(done);
  await waitFor(() => done.getCharacteristic(handler.eve.TotalConsumption).value === 1190.4);
});

test('removing the Python runtime touches only that folder', async () => {
  const { removePythonRuntime } = await import('../src/storage.js');
  const paths = pluginPaths(tmpDir());
  fs.mkdirSync(path.join(paths.venv, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(paths.venv, 'lib', 'big.so'), Buffer.alloc(4096));
  fs.writeFileSync(paths.runtimeMarker, '{}');
  fs.mkdirSync(paths.credentials, { recursive: true });
  fs.writeFileSync(path.join(paths.credentials, 'client.key'), 'key');
  fs.writeFileSync(paths.addresses, '{}');
  const { freed } = removePythonRuntime(paths);
  assert.equal(freed, 4096);
  assert.equal(fs.existsSync(paths.venv), false);
  assert.equal(fs.existsSync(paths.runtimeMarker), false);
  assert.equal(fs.readFileSync(path.join(paths.credentials, 'client.key'), 'utf8'), 'key');
  assert.ok(fs.existsSync(paths.addresses));
});

test('washer extras: progress, child lock and alert appear only when asked for, and follow the appliance', async (t) => {
  const W = fixture('washer_topload').identity.di;
  const { platform } = await boot({ devices: [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }],
    config: { devices: [{ host: '10.0.0.9', name: 'Washer', features: { progressTile: true, kidsLockSensor: true, alertSensor: true } }] } });
  t.after(() => platform.stop());
  await online(platform, W);
  const { handler } = platform.devices.get(W);
  const C = platform.api.hap.Characteristic;
  const progress = handler.services.get('progress').getCharacteristic(C.CurrentRelativeHumidity);
  const lock = handler.services.get('kidsLock').getCharacteristic(C.LockCurrentState);
  const alert = handler.services.get('alert').getCharacteristic(C.OccupancyDetected);
  assert.equal(handler.services.get('progress').getCharacteristic(C.ConfiguredName).value, 'Washer Progress');
  // Idle: the stale 1 % is not shown, the lock is open, nothing is wrong.
  assert.deepEqual([progress.value, lock.value, alert.value], [0, C.LockCurrentState.UNSECURED, 0]);
  const sim = (p, body) => platform.helper.request('sim', { key: W, action: 'remote', path: p, body });
  await sim(['operational', 'state', 'vs', '0'], { [`${V}state`]: 'Run', [`${V}progressPercentage`]: '68' });
  await sim(['kidslock', '0'], { value: true });
  await sim(['alarms', 'vs', '0'], { [`${V}items`]: [{ [`${V}code`]: 'DoorOpen_ON' }, { [`${V}code`]: 'Drain_OFF' }] });
  await waitFor(() => progress.value === 68 && lock.value === C.LockCurrentState.SECURED && alert.value === 1);
});

test('washer course group: a reading without the course list keeps the group where it is (it came back in the default room), and sends nothing', async (t) => {
  const { WasherAccessory } = await import('../src/homekit/washerAccessory.js');
  WasherAccessory.controlWaitMs = 200;
  const W = fixture('washer_topload').identity.di;
  const listed = fixture('washer_topload').resources['/course/vs/0'][`${V}supportedOptions`];
  const { api, platform } = await boot({ devices: [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }],
    config: { devices: [{ host: '10.0.0.9', name: 'Washer', features: { ctlCourse: true } }] } });
  t.after(() => platform.stop());
  await online(platform, W);
  const { handler, link } = platform.devices.get(W);
  const C = platform.api.hap.Characteristic;
  const group = () => api.registered.map((r) => r.accessory).find((x) => x.displayName === 'Washer Course');
  await waitFor(() => group() && handler.services.has('ctlCourse:08'));
  const before = group();
  const writes = async () => (await platform.helper.request('sim', { key: W, action: 'writes' })).writes;

  // The washer sends a reading without its course list: it offers only "the next course" then.
  await platform.helper.request('sim', { key: W, action: 'remote', path: ['course', 'vs', '0'], body: { [`${V}supportedOptions`]: [] } });
  await waitFor(() => Array.isArray(link.resources['/course/vs/0'][`${V}supportedOptions`]) && !link.resources['/course/vs/0'][`${V}supportedOptions`].length);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(api.unregistered.filter((a) => a.displayName === 'Washer Course').length, 0, 'the group stays in HomeKit, in its room');
  assert.equal(group(), before);
  assert.ok(handler.services.has('ctlCourse:08'));
  assert.equal(handler.services.has('ctlCourse'), false, 'no plain "next course" switch appears beside it');
  // A course pressed now is not sent: the form offered would step to another course.
  const from = await writes();
  await handler.services.get('ctlCourse:08').getCharacteristic(C.On).handleSetRequest(true);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(await writes() - from, 0);

  // The list is back: the same accessory, the same switches.
  await platform.helper.request('sim', { key: W, action: 'remote', path: ['course', 'vs', '0'], body: { [`${V}supportedOptions`]: listed } });
  await waitFor(() => link.resources['/course/vs/0'][`${V}supportedOptions`].length > 0);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(group(), before);
  assert.equal(api.unregistered.filter((a) => a.displayName === 'Washer Course').length, 0);
});

test('washer control trial: only ticked controls appear; a choice is a group of switches with one on, and a refusal is recorded', async (t) => {
  const { WasherAccessory } = await import('../src/homekit/washerAccessory.js');
  WasherAccessory.controlWaitMs = 200;
  const W = fixture('washer_topload').identity.di;
  const { platform } = await boot({ devices: [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }],
    config: { devices: [{ host: '10.0.0.9', name: 'Washer', features: { ctlSpin: true, ctlPower: true, ctlKidsLock: true, ctlCourse: true, ctlWaterTemp: true, ctlStop: true } }] } });
  t.after(() => platform.stop());
  await online(platform, W);
  const { handler, link } = platform.devices.get(W);
  const C = platform.api.hap.Characteristic;
  // Not ticked: no switch, so nothing can be sent by mistake.
  assert.equal(handler.services.has('ctlRun'), false);
  assert.equal(handler.services.has('ctlBuzzer'), false);
  assert.equal(handler.services.has('unload'), false);
  // A choice is a group of switches on an accessory of its own, one per value of the washer's own list.
  const writes = async () => (await platform.helper.request('sim', { key: W, action: 'writes' })).writes;
  const spin = (v) => handler.services.get(`ctlSpin:${v}`).getCharacteristic(C.On);
  assert.equal(handler.services.has('ctlSpin'), false);
  const spinGroup = platform.api.registered.map((r) => r.accessory).find((a) => a.displayName === 'Washer Spin');
  assert.equal(spinGroup.context.groupOf, W);
  assert.deepEqual(spinGroup.services.filter((x) => String(x.subtype ?? '').includes(':')).map((x) => x.getCharacteristic(C.ConfiguredName).value),
    ['Spin Rinse Hold', 'Spin Extra Low', 'Spin Low', 'Spin Medium', 'Spin High', 'Spin Extra High']);
  assert.equal(platform.devices.get(W).accessory.services.some((x) => String(x.subtype ?? '').startsWith('ctlSpin')), false);
  await waitFor(() => spin('Medium').value === true && spin('High').value === false);
  const before = await writes();
  await spin('ExtraLow').handleSetRequest(true);
  await waitFor(() => spin('Medium').value === false && spin('ExtraLow').value === true);
  await handler.controlJob;
  assert.equal(link.resources['/washer/vs/0'][`${V}spinLevel`], 'ExtraLow');
  assert.deepEqual({ ...handler.context.controlTrials.ctlSpin, at: 0 }, { at: 0, accepted: true, before: 'Medium', after: 'ExtraLow' });
  assert.equal(await writes() - before, 1);
  // Seen on a real washer: a routine reading arrived between the command and the washer's own
  // report, and was read as "nothing changed". Such a reading no longer ends the wait.
  await new Promise((r) => setTimeout(r, 1100));
  const staleFrom = await writes();
  await spin('High').handleSetRequest(true);
  link.emit('update', link.resources);
  await handler.controlJob;
  assert.deepEqual({ ...handler.context.controlTrials.ctlSpin, at: 0 }, { at: 0, accepted: true, before: 'ExtraLow', after: 'High' });
  assert.equal(spin('High').value, true);
  // Three choices in a hurry: one command at a time, and of those waiting only the newest is sent.
  await spin('Low').handleSetRequest(true);
  await spin('Medium').handleSetRequest(true);
  await spin('ExtraHigh').handleSetRequest(true);
  await handler.controlJob;
  assert.equal(link.resources['/washer/vs/0'][`${V}spinLevel`], 'ExtraHigh');
  assert.equal(await writes() - staleFrom, 3); // High, Low, ExtraHigh: Medium was overtaken while waiting
  await waitFor(() => spin('ExtraHigh').value === true && spin('Low').value === false && spin('High').value === false);
  // Water temperature: one switch per name, like a power strip with one socket on.
  const temp = (v) => handler.services.get(`ctlWaterTemp:${v}`).getCharacteristic(C.On);
  assert.equal(handler.services.has('ctlWaterTemp'), false);
  assert.equal(handler.services.get('ctlWaterTemp:Hot').getCharacteristic(C.ConfiguredName).value, 'Water Hot');
  await waitFor(() => temp('Cold').value === true && temp('Warm').value === false && temp('Hot').value === false);
  const tempFrom = await writes();
  for (let i = 0; i < 12; i += 1) {
    await temp('Hot').handleSetRequest(true); // a flurry is one command
  }
  await waitFor(() => temp('Cold').value === false && temp('Hot').value === true); // the other goes off at once
  await handler.controlJob;
  assert.equal(link.resources['/washer/vs/0'][`${V}waterValve`], 'Hot');
  assert.equal(await writes() - tempFrom, 1);
  assert.deepEqual({ ...handler.context.controlTrials.ctlWaterTemp, at: 0 }, { at: 0, accepted: true, before: 'Cold', after: 'Hot' });
  // Switching the chosen one off is not a command: it comes back on.
  await temp('Hot').handleSetRequest(false);
  await waitFor(() => temp('Hot').value === true);
  assert.equal(await writes() - tempFrom, 1);
  // Power: the switch follows what the washer reports.
  await handler.services.get('ctlPower').getCharacteristic(C.On).handleSetRequest(true);
  await handler.controlJob;
  await waitFor(() => handler.services.get('ctlPower').getCharacteristic(C.On).value === true);
  // Seen on a real washer: one use of a tile arrived as a dozen writes within a second. One command goes out.
  const burstFrom = await writes();
  const power = handler.services.get('ctlPower').getCharacteristic(C.On);
  for (let i = 0; i < 12; i += 1) {
    await power.handleSetRequest(false);
  }
  await handler.controlJob;
  assert.equal(await writes() - burstFrom, 1);
  // A press: on and off in a flurry is one press, and its "off" is never a command.
  const stop = handler.services.get('ctlStop').getCharacteristic(C.On);
  const stopFrom = await writes();
  for (let i = 0; i < 6; i += 1) {
    await stop.handleSetRequest(true);
    await stop.handleSetRequest(false);
  }
  await handler.controlJob;
  assert.equal(await writes() - stopFrom, 1);
  // Courses: the washer lists its own, so they are a group, named as on the panel where the model is known.
  assert.equal(handler.services.has('ctlCourse'), false);
  const courseGroup = platform.api.registered.map((r) => r.accessory).find((x) => x.displayName === 'Washer Course');
  assert.deepEqual(courseGroup.services.filter((x) => String(x.subtype ?? '').includes(':')).map((x) => x.getCharacteristic(C.ConfiguredName).value),
    ['Normal', 'AI Wash', 'Quick Wash', 'Delicates', 'Hygiene Steam', 'Bedding',
      'Energy Saving', 'Rinse and Spin', 'Tub Clean', 'Downloaded', 'Tub Clean 4D']); // the group's title says "Course"

  const course = (code) => handler.services.get(`ctlCourse:${code}`).getCharacteristic(C.On);
  await waitFor(() => course('01').value === true && course('08').value === false);
  const courseFrom = await writes();
  await course('08').handleSetRequest(true);
  await handler.controlJob;
  assert.equal(await writes() - courseFrom, 1); // the form a real washer takes goes first
  assert.equal(handler.context.controlTrials.ctlCourse.after, '08');
  await waitFor(() => course('08').value === true && course('01').value === false);
  assert.equal(handler.context.controlForms.ctlCourse, 'course/vs/0');
  await new Promise((r) => setTimeout(r, 50));
  const againFrom = await writes();
  await course('2B').handleSetRequest(true);
  await handler.controlJob;
  assert.equal(await writes() - againFrom, 1);
  assert.equal(handler.context.controlTrials.ctlCourse.after, '2B');
  // A washer that says "accepted" and does nothing: the next form is tried too. The plain value
  // is what says whether it is locked, so the vendor word alone does not make the tile read locked.
  await platform.helper.request('sim', { key: W, action: 'refuse', value: 'ignore-once' });
  const lockFrom = await writes();
  await handler.services.get('kidsLock').getCharacteristic(C.LockTargetState).handleSetRequest(C.LockTargetState.SECURED);
  await handler.controlJob;
  assert.equal(await writes() - lockFrom, 2);
  assert.equal(link.resources['/kidslock/vs/0'][`${V}kidsLock`], 'On');
  assert.equal(handler.context.controlTrials.ctlKidsLock.after, 'false/On');
  await waitFor(() => handler.services.get('kidsLock').getCharacteristic(C.LockCurrentState).value === C.LockCurrentState.UNSECURED);
  // Locked for real (the plain value), then opened again.
  await new Promise((r) => setTimeout(r, 1100));
  await handler.services.get('kidsLock').getCharacteristic(C.LockTargetState).handleSetRequest(C.LockTargetState.SECURED);
  await handler.controlJob;
  await waitFor(() => handler.services.get('kidsLock').getCharacteristic(C.LockCurrentState).value === C.LockCurrentState.SECURED);
  await new Promise((r) => setTimeout(r, 1100));
  await handler.services.get('kidsLock').getCharacteristic(C.LockTargetState).handleSetRequest(C.LockTargetState.UNSECURED);
  await handler.controlJob;
  await waitFor(() => handler.services.get('kidsLock').getCharacteristic(C.LockCurrentState).value === C.LockCurrentState.UNSECURED);
  await new Promise((r) => setTimeout(r, 1100));
  // A washer that refuses: every candidate is tried once, and the trial says "not accepted".
  await platform.helper.request('sim', { key: W, action: 'refuse', value: true });
  const mid = await writes();
  await handler.services.get('kidsLock').getCharacteristic(C.LockTargetState).handleSetRequest(C.LockTargetState.SECURED);
  await handler.controlJob;
  assert.equal(handler.context.controlTrials.ctlKidsLock.accepted, false);
  assert.equal(await writes() - mid, 2); // the plain lock, then the vendor word
  assert.equal(handler.services.get('kidsLock').getCharacteristic(C.LockCurrentState).value, C.LockCurrentState.UNSECURED);
});

test('washer choice groups: kept across a restart with the option on, removed when it is unticked or the washer leaves', async (t) => {
  const W = fixture('washer_topload').identity.di;
  const devices = [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }];
  const entry = (features) => ({ devices: [{ host: '10.0.0.9', id: W, name: 'Washer', features }] });
  const first = await boot({ devices, config: entry({ ctlRinse: true }) });
  await online(first.platform, W);
  const cached = first.platform.api.registered.map((r) => r.accessory);
  assert.deepEqual(cached.map((a) => a.displayName).sort(), ['Washer', 'Washer Rinse']);
  await first.platform.stop();
  // Restart, same settings: nothing is added again and nothing is removed.
  const second = await boot({ storage: first.storage, devices, config: entry({ ctlRinse: true }), cached });
  await online(second.platform, W);
  assert.equal(second.platform.api.registered.length, 0);
  assert.equal(second.platform.api.unregistered.length, 0);
  assert.equal(second.platform.devices.get(W).handler.services.get('ctlRinse:1').getCharacteristic(second.platform.api.hap.Characteristic.On).value, true);
  await second.platform.stop();
  // The panel's extra buttons sit together on an accessory of their own, named as on the panel.
  const fourth = await boot({ storage: first.storage, devices, config: entry({ ctlRinse: true, ctlSuperSpeed: true, ctlBubbleStorm: true, smartControlSensor: true }), cached });
  await online(fourth.platform, W);
  const C4 = fourth.platform.api.hap.Characteristic;
  const optionsGroup = fourth.platform.api.registered.map((r) => r.accessory).find((a) => a.displayName === 'Washer Options');
  assert.deepEqual(optionsGroup.services.filter((x) => x.subtype).map((x) => x.getCharacteristic(C4.ConfiguredName).value), ['Super Speed', 'Eco Bubble']);
  assert.equal(fourth.platform.devices.get(W).accessory.services.some((x) => String(x.subtype ?? '').startsWith('ctlSuperSpeed')), false);
  const { WasherAccessory } = await import('../src/homekit/washerAccessory.js');
  WasherAccessory.controlWaitMs = 200;
  const h4 = fourth.platform.devices.get(W).handler;
  await h4.services.get('ctlSuperSpeed').getCharacteristic(C4.On).handleSetRequest(true);
  await h4.controlJob;
  assert.deepEqual({ ...h4.context.controlTrials.ctlSuperSpeed, at: 0 }, { at: 0, accepted: true, before: 'Off', after: 'On' });
  // Smart Control is set at the panel only: a sensor, detected while it is on.
  const smart = h4.services.get('smartControl');
  assert.equal(smart.UUID, fourth.platform.api.hap.Service.OccupancySensor.UUID);
  assert.equal(smart.getCharacteristic(C4.OccupancyDetected).value, 0);
  await fourth.platform.helper.request('write', { key: W, path: ['remotectrl', '0'], body: { value: true } }).catch(() => {});
  await fourth.platform.stop();
  // Unticked: the group leaves, the washer stays.
  const third = await boot({ storage: first.storage, devices, config: entry({}), cached });
  t.after(() => third.platform.stop());
  await online(third.platform, W);
  assert.deepEqual(third.platform.api.unregistered.map((a) => a.displayName), ['Washer Rinse']);
});

test('washer not reachable: every tile says "No Response", as Apple Home shows an accessory it cannot reach', async (t) => {
  const W = fixture('washer_topload').identity.di;
  const { platform } = await boot({ devices: [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }], config: { devices: [{ host: '10.0.0.9', name: 'Washer' }] } });
  t.after(() => platform.stop());
  await online(platform, W);
  const { handler } = platform.devices.get(W);
  const C = platform.api.hap.Characteristic;
  const main = [C.Active, C.LockCurrentState, C.On, C.OccupancyDetected, C.CurrentRelativeHumidity];
  const codes = () => [...new Set(handler.services.values())].map((s) => s.getCharacteristic(main.find((c) => s.testCharacteristic(c))).statusCode);
  assert.ok(codes().length >= 2);
  await platform.helper.request('sim', { key: W, action: 'offline' });
  await waitFor(() => codes().every((c) => c === -70402));
  await platform.helper.request('sim', { key: W, action: 'online' });
  await waitFor(() => codes().every((c) => c === 0));
});

test('washer: extras stay away by default, and the not-used list names only what is not read', async () => {
  const fx = fixture('washer_topload');
  const described = describeDevice(fx.identity, fx.resources);
  assert.ok(!described.unknownResources.includes('/operational/state/vs/0'));
  assert.ok(!described.unknownResources.includes('/energy/consumption/vs/0'));
  assert.ok(described.unknownResources.includes('/washer/vs/0'));
  assert.equal(described.features.find((r) => r.id === 'washCount').value, 211);
});

test('washer tile styles: a tile that stays writable (also when 1.0.18 left "readonly" in the settings), or a running sensor', async (t) => {
  const W = fixture('washer_topload').identity.di;
  const devices = [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }];
  const a = await boot({ devices, config: { devices: [{ host: '10.0.0.9', name: 'Washer', cycleStyle: 'readonly' }] } });
  await online(a.platform, W);
  const { Characteristic: C, Perms } = a.api.hap;
  const valve = a.platform.devices.get(W).handler.services.get('cycle');
  // Without write permission the Home app shows "No Response" after a tap.
  assert.ok(valve.getCharacteristic(C.Active).props.perms.includes(Perms.PAIRED_WRITE));
  await a.platform.stop();

  const b = await boot({ devices, config: { devices: [{ host: '10.0.0.9', name: 'Washer', cycleStyle: 'sensor' }] } });
  t.after(() => b.platform.stop());
  await online(b.platform, W);
  const running = b.platform.devices.get(W).handler.services.get('cycle');
  assert.equal(running.UUID, b.api.hap.Service.OccupancySensor.UUID);
  assert.equal(running.getCharacteristic(C.ConfiguredName).value, 'Washer');
  await b.platform.helper.request('sim', { key: W, action: 'remote', path: ['operational', 'state', 'vs', '0'], body: { [`${V}state`]: 'Run' } });
  await waitFor(() => running.getCharacteristic(C.OccupancyDetected).value === 1);
});

test('start-up: appliances are asked one after another, a moment apart', async (t) => {
  const devices = [ac('10.0.0.5'), ac('10.0.0.6'), ac('10.0.0.7')];
  const asked = [];
  const factory = helperFactory(devices);
  const { platform } = await boot({
    devices,
    config: { devices: [{ host: '10.0.0.5' }, { host: '10.0.0.6' }, { host: '10.0.0.7' }] },
    overrides: {
      startGapMs: 120,
      createHelper: (paths) => {
        const helper = factory(paths);
        const request = helper.request.bind(helper);
        helper.request = (cmd, args, ...rest) => { if (cmd === 'probe') { asked.push([args.host, Date.now()]); } return request(cmd, args, ...rest); };
        return helper;
      },
    },
  });
  t.after(() => platform.stop());
  await waitFor(() => asked.length === 3);
  assert.deepEqual(asked.map(([host]) => host), ['10.0.0.5', '10.0.0.6', '10.0.0.7']);
  assert.ok(asked[1][1] - asked[0][1] >= 90 && asked[2][1] - asked[1][1] >= 90, 'each start waits for its turn');
});

test('a failed connection says where it stopped and after how long', () => {
  assert.equal(failureText({ message: 'session operation timed out', stage: 'session', afterMs: 12040 }),
    ' (session operation timed out; stopped at: opening the secure session, after 12.0s)');
  assert.equal(failureText({ message: 'helper stopped' }), ' (helper stopped)');
  assert.equal(failureText({ message: 'session operation failed', stage: 'session', afterMs: 4100, why: 'sslv3 alert handshake failure' }),
    ' (session operation failed; stopped at: opening the secure session, after 4.1s; the appliance said: sslv3 alert handshake failure)');
  assert.equal(failureText(null), '');
});

test('start-up: nothing is asked before the settle time has passed', async (t) => {
  const devices = [ac('10.0.0.5')];
  let first = 0;
  const factory = helperFactory(devices);
  const began = Date.now();
  const { platform } = await boot({
    devices,
    config: { devices: [{ host: '10.0.0.5' }] },
    overrides: {
      startSettleMs: 200,
      createHelper: (paths) => {
        const helper = factory(paths);
        const request = helper.request.bind(helper);
        helper.request = (cmd, ...rest) => { if (cmd === 'probe' && !first) { first = Date.now(); } return request(cmd, ...rest); };
        return helper;
      },
    },
  });
  t.after(() => platform.stop());
  await waitFor(() => first > 0);
  assert.ok(first - began >= 190, 'the first appliance waits for the settle time');
});

test('an air purifier found on the network gets its own accessory, where earlier versions only listed it', async (t) => {
  const P = fixture('purifier_tower').identity.di;
  const { api, platform } = await boot({ devices: [{ host: '10.0.0.30', fixture: fixturePath('purifier_tower') }], config: { devices: [{ host: '10.0.0.30', name: 'Purifier' }] } });
  t.after(() => platform.stop());
  await online(platform, P);
  assert.equal(api.registered.length, 1);
  const { handler } = platform.devices.get(P);
  const { Service, Characteristic: C, Categories } = platform.api.hap;
  assert.equal(api.registered[0].accessory.category, Categories.AIR_PURIFIER);
  assert.equal(api.registered[0].accessory.context.family, 'appliance');
  assert.equal(handler.services.get('speed').UUID, Service.AirPurifier.UUID);
  assert.equal(handler.services.get('airQuality').getCharacteristic(C.PM2_5Density).value, 5);
});

test('polling interval: at least 4 seconds, 5 when unset; a lower saved value is used as 4', async () => {
  const { pollSeconds, MIN_POLL_S, DEFAULT_POLL_S } = await import('../src/platform.js');
  assert.equal(MIN_POLL_S, 4);
  assert.equal(DEFAULT_POLL_S, 5);
  assert.equal(pollSeconds(undefined), 5);
  assert.equal(pollSeconds(2), 4);
  assert.equal(pollSeconds(4), 4);
  assert.equal(pollSeconds(10), 10);
  assert.equal(pollSeconds(999), 300);
  assert.equal(pollSeconds('x'), 5);
});

test('washer stages: a sensor for each stage the washer lists, drum clean as its own, on by default and removable', async (t) => {
  const W = fixture('washer_topload').identity.di;
  const { platform } = await boot({ devices: [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }], config: { devices: [{ host: '10.0.0.9', name: 'Washer' }] } });
  t.after(() => platform.stop());
  await online(platform, W);
  const { handler } = platform.devices.get(W);
  const C = platform.api.hap.Characteristic;
  const on = (key) => handler.services.get(key)?.getCharacteristic(C.OccupancyDetected).value;
  assert.deepEqual(['wash', 'rinse', 'spin', 'drumClean'].map((k) => handler.services.get(k)?.getCharacteristic(C.ConfiguredName).value),
    ['Washer Washing', 'Washer Rinsing', 'Washer Spinning', 'Washer Drum Clean']);
  assert.deepEqual(['wash', 'rinse', 'spin', 'drumClean'].map(on), [0, 0, 0, 0], 'idle: nothing detected');
  // One group in the Home app, with the cycle tile in front.
  assert.deepEqual([...handler.services].filter(([, svc]) => svc.isPrimaryService).map(([k]) => k), ['cycle']);

  const state = (body) => platform.helper.request('sim', { key: W, action: 'remote', path: ['operational', 'state', 'vs', '0'], body });
  await state({ [`${V}state`]: 'Run', [`${V}progress`]: 'Wash', [`${V}remainingTime`]: '00:41:00' });
  await waitFor(() => on('wash') === 1);
  await state({ [`${V}state`]: 'Run', [`${V}progress`]: 'Rinse', [`${V}remainingTime`]: '00:20:00' });
  await waitFor(() => on('rinse') === 1);
  assert.equal(on('wash'), 0, 'one stage at a time');
  // A top-loader names its whole drum clean as a stage of its own, outside its supported list.
  await state({ [`${V}state`]: 'Run', [`${V}progress`]: 'Drumcleaning', [`${V}remainingTime`]: '01:42:00' });
  await waitFor(() => on('drumClean') === 1);
  assert.deepEqual(['wash', 'rinse', 'spin'].map(on), [0, 0, 0]);
  await state({ [`${V}state`]: 'Ready', [`${V}progress`]: 'None', [`${V}remainingTime`]: '00:57:00' });
  await waitFor(() => on('drumClean') === 0);

  const off = await boot({ devices: [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }], config: { devices: [{ host: '10.0.0.9', name: 'Washer', features: { stageSensors: false, drumCleanSensor: false } }] } });
  t.after(() => off.platform.stop());
  await online(off.platform, W);
  const other = off.platform.devices.get(W).handler;
  assert.deepEqual(['wash', 'rinse', 'spin', 'drumClean'].filter((k) => other.services.has(k)), [], 'switched off: removed');

  const bare = await boot({ devices: [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }], config: { devices: [{ host: '10.0.0.9', name: 'Washer', features: { cycleTile: false } }] } });
  t.after(() => bare.platform.stop());
  await online(bare.platform, W);
  const third = bare.platform.devices.get(W).handler;
  assert.deepEqual([...third.services].filter(([, svc]) => svc.isPrimaryService).map(([k]) => k), ['finished'], 'no cycle tile: the finished sensor in front');
});

test('washer course: the code, its table and drum clean; the last drum clean from the appliance log', async () => {
  const { washerCourse, lastDrumClean } = await import('../src/capabilities/washer.js');
  const res = (options, table) => ({ '/course/vs/0': { [`${V}options`]: options }, ...(table ? { '/st/washercourse/vs/0': { [`${V}st.courseTable`]: table } } : {}) });
  assert.deepEqual(washerCourse(res(['Course_82'], 'Table_02')), { code: '82', table: 'Table_02', drumClean: true });
  assert.deepEqual(washerCourse(res(['Course_01'], 'Table_02')), { code: '01', table: 'Table_02', drumClean: false });
  assert.equal(washerCourse(res(['Course_82'])).drumClean, false, 'no table: the code alone names nothing');
  assert.equal(washerCourse(res([])), null);
  assert.equal(lastDrumClean(res(['DrumCleanLog_2025-10-27T21:43:10|2026-10-06T01:13:37|2026-08-27T04:16:06'])), '2026-10-06');
  assert.equal(lastDrumClean(res(['WashingTimes_5'])), null);
});

test('washer alarm: a code confirmed on a real washer is explained; any other is shown as sent', async () => {
  const { alarmText, buildWasherModel, washerFeatureRows } = await import('../src/capabilities/washer.js');
  assert.equal(alarmText('ErrorCode_DC'), 'ErrorCode_DC (the lid was opened during a cycle)');
  assert.equal(alarmText('ErrorCode_UB'), 'ErrorCode_UB (the load is unbalanced; spread the laundry out in the drum)');
  assert.equal(alarmText('ErrorCode_XX'), 'ErrorCode_XX', 'no guess for an unconfirmed code');
  const res = { '/alarms/vs/0': { [`${V}items`]: [{ [`${V}code`]: 'ErrorCode_DC', [`${V}state`]: 'Created' }, { [`${V}code`]: 'ErrorCode_XX', [`${V}state`]: 'Created' }] } };
  assert.equal(washerFeatureRows(buildWasherModel(res)).find((r) => r.id === 'alarms').value, 'ErrorCode_DC / ErrorCode_XX');
});

test('washer that keeps saying "Run" at the stage "Finish": the notice comes there, once, and the tile stops', async (t) => {
  const W = fixture('washer_topload').identity.di;
  const { platform } = await boot({ devices: [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }], config: { devices: [{ host: '10.0.0.9', id: W, name: 'Washer' }] } });
  t.after(() => platform.stop());
  await online(platform, W);
  const { handler } = platform.devices.get(W);
  const C = platform.api.hap.Characteristic;
  const done = handler.services.get('finished').getCharacteristic(C.OccupancyDetected);
  const tile = handler.services.get('cycle').getCharacteristic(C.InUse);
  const state = (body) => platform.helper.request('sim', { key: W, action: 'remote', path: ['operational', 'state', 'vs', '0'], body });
  await state({ [`${V}state`]: 'Run', [`${V}progress`]: 'Spin', [`${V}remainingTime`]: '00:05:00' });
  await waitFor(() => tile.value === 1);
  assert.equal(done.value, 0);
  // The washer's meters move during the cycle: 0.5 kWh and 107 L.
  await platform.helper.request('sim', { key: W, action: 'remote', path: ['energy', 'consumption', 'vs', '0'], body: { [`${V}cumulativePower`]: '1190900' } });
  await platform.helper.request('sim', { key: W, action: 'remote', path: ['water', 'consumption', 'vs', '0'], body: { [`${V}cumulativeWater`]: '289620000' } });
  await state({ [`${V}state`]: 'Run', [`${V}progress`]: 'Finish', [`${V}remainingTime`]: '00:00:00' });
  await waitFor(() => done.value === 1);
  assert.equal(tile.value, 0);
  assert.deepEqual({ ...handler.context.washerLastCycle, at: 0 }, { at: 0, kWh: 0.5, litres: 107 });
  // Switched off at the wall later: nothing more is said.
  await state({ [`${V}state`]: 'Ready', [`${V}progress`]: 'None' });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(handler.finished, true);
});

test('washer unload reminder: off unless asked for; it repeats while the washing stays inside and stops when the washer is switched off', async (t) => {
  const { WasherAccessory } = await import('../src/homekit/washerAccessory.js');
  const kept = [WasherAccessory.unloadEveryMs, WasherAccessory.unloadHoldMs];
  [WasherAccessory.unloadEveryMs, WasherAccessory.unloadHoldMs] = [300, 100];
  const W = fixture('washer_topload').identity.di;
  const { platform } = await boot({ devices: [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }],
    config: { devices: [{ host: '10.0.0.9', id: W, name: 'Washer', features: { unloadSensor: true } }] } });
  t.after(() => { [WasherAccessory.unloadEveryMs, WasherAccessory.unloadHoldMs] = kept; return platform.stop(); });
  await online(platform, W);
  const { handler } = platform.devices.get(W);
  const C = platform.api.hap.Characteristic;
  const unload = handler.services.get('unload').getCharacteristic(C.OccupancyDetected);
  assert.equal(handler.services.get('unload').getCharacteristic(C.ConfiguredName).value, 'Washer Unload');
  const state = (body) => platform.helper.request('sim', { key: W, action: 'remote', path: ['operational', 'state', 'vs', '0'], body });
  await state({ [`${V}state`]: 'Run', [`${V}progress`]: 'Spin', [`${V}remainingTime`]: '00:05:00' });
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(unload.value, 0); // nothing while a cycle runs
  await state({ [`${V}state`]: 'Run', [`${V}progress`]: 'Finish', [`${V}remainingTime`]: '00:00:00' });
  await waitFor(() => unload.value === 1, 2000);
  await waitFor(() => unload.value === 0, 2000);
  await waitFor(() => unload.value === 1, 2000); // and again
  await state({ [`${V}state`]: 'Ready', [`${V}progress`]: 'None' });
  await waitFor(() => unload.value === 0, 2000);
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(unload.value, 0); // switched off: no more reminders
});

test('washer switched off in the middle of a cycle: stopped, not finished, no notice; on again, a new cycle', async (t) => {
  const W = fixture('washer_topload').identity.di;
  const { platform } = await boot({ devices: [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }], config: { devices: [{ host: '10.0.0.9', name: 'Washer' }] } });
  t.after(() => platform.stop());
  await online(platform, W);
  const { handler, accessory } = platform.devices.get(W);
  const C = platform.api.hap.Characteristic;
  const done = handler.services.get('finished').getCharacteristic(C.OccupancyDetected);
  const sim = (path, body) => platform.helper.request('sim', { key: W, action: 'remote', path, body });
  const state = (body) => sim(['operational', 'state', 'vs', '0'], body);
  const lines = [];
  const info = handler.log.info;
  handler.log.info = (m) => { lines.push(m); return info.call(handler.log, m); };
  t.after(() => { handler.log.info = info; });

  await sim(['power', 'vs', '0'], { [`${V}power`]: 'On' });
  await state({ [`${V}state`]: 'Run', [`${V}progress`]: 'Drumcleaning', [`${V}remainingTime`]: '01:42:00' });
  await waitFor(() => accessory.context.washerSeen?.poweredOn === true);
  // Switched off from another app: the washer says Off and, on some models, Finish.
  await sim(['power', 'vs', '0'], { [`${V}power`]: 'Off' });
  await state({ [`${V}state`]: 'Finish', [`${V}progress`]: 'Finish', [`${V}remainingTime`]: '00:00:00' });
  await waitFor(() => accessory.context.washerSeen?.inCycle === false);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(done.value, 0, 'no "finished" notice');
  assert.ok(lines.some((m) => /switched off; no "finished" notice/.test(m)));

  await sim(['power', 'vs', '0'], { [`${V}power`]: 'On' });
  await state({ [`${V}state`]: 'Run', [`${V}progress`]: 'Drumcleaning', [`${V}remainingTime`]: '01:40:00' });
  await waitFor(() => lines.some((m) => /cycle started/.test(m)));
});

test('washer control, a form the washer has carried out before: the next command goes once the washer has answered, and each report is still checked', async (t) => {
  const { WasherAccessory } = await import('../src/homekit/washerAccessory.js');
  WasherAccessory.controlWaitMs = 1500;
  WasherAccessory.sendGapMs = 50;
  const W = fixture('washer_topload').identity.di;
  // As both engines do: no reading for a while after a write, and a newer write starts that wait again.
  const { platform } = await boot({ devices: [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }],
    config: { devices: [{ host: '10.0.0.9', name: 'Washer', features: { ctlSpin: true, ctlRinse: true, ctlCourse: true } }] },
    overrides: { createHelper: helperFactory([{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }], { FAKE_QUIET_MS: '600', FAKE_POLL_MS: '5000' }) } });
  t.after(() => platform.stop());
  await online(platform, W);
  const { handler, link } = platform.devices.get(W);
  const C = platform.api.hap.Characteristic;
  const on = (key) => handler.services.get(key).getCharacteristic(C.On);
  const writes = async () => (await platform.helper.request('sim', { key: W, action: 'writes' })).writes;
  const free = (id) => [...handler.services.keys()].filter((k) => k.startsWith(`${id}:`)).filter((k) => on(k).value !== true);
  // First use: the form is not known yet, so the command waits for the washer's report.
  for (const id of ['ctlSpin', 'ctlRinse', 'ctlCourse']) {
    await on(free(id)[0]).handleSetRequest(true);
    await handler.controlJob;
  }
  assert.deepEqual(Object.keys(handler.context.controlForms).sort(), ['ctlCourse', 'ctlRinse', 'ctlSpin']);
  // Known forms: three settings in a hurry reach the washer before its first reading comes.
  const from = await writes();
  let readings = 0;
  const count = () => { readings += 1; };
  link.on('update', count);
  const picks = ['ctlSpin', 'ctlRinse', 'ctlCourse'].map((id) => free(id)[0]);
  const jobs = [];
  for (const key of picks) {
    await on(key).handleSetRequest(true);
    jobs.push(handler.controlJob);
  }
  await waitFor(async () => (await writes()) - from === 3);
  assert.equal(readings, 0);
  await Promise.all(jobs);
  link.off('update', count);
  for (const key of picks) {
    assert.equal(on(key).value, true);
    assert.equal(handler.context.controlTrials[key.split(':')[0]].accepted, true);
  }
  assert.equal(await writes() - from, 3);
  // The known form answered "accepted" and nothing changed: the next form is tried, in its turn.
  await new Promise((r) => setTimeout(r, 1100));
  await platform.helper.request('sim', { key: W, action: 'refuse', value: 'ignore-once' });
  const again = await writes();
  const course = free('ctlCourse')[0];
  await on(course).handleSetRequest(true);
  await handler.controlJob;
  assert.equal(await writes() - again, 2);
});

test('washer groups stay while the washer does not list them: a group leaves only when it is unticked', async (t) => {
  const W = fixture('washer_topload').identity.di;
  const { platform } = await boot({ devices: [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }],
    config: { devices: [{ host: '10.0.0.9', name: 'Washer', features: { ctlSuperSpeed: true, ctlBubbleStorm: true, ctlSpin: true } }] } });
  t.after(() => platform.stop());
  await online(platform, W);
  const { handler } = platform.devices.get(W);
  const C = platform.api.hap.Characteristic;
  assert.deepEqual(platform.api.registered.map((r) => r.accessory.displayName).sort(), ['Washer', 'Washer Options', 'Washer Spin']);
  // Seen on a real washer: for a while it listed no extras. Their group left Apple Home and came back
  // as a new accessory, outside the room it had been given.
  await platform.helper.request('sim', { key: W, action: 'remote', path: ['course', 'vs', '0'], body: { [`${V}options`]: [] } });
  await waitFor(() => handler.model.supports.course === false);
  assert.deepEqual(platform.api.unregistered, []);
  assert.equal(handler.services.has('ctlSuperSpeed'), true);
  assert.equal(handler.services.get('ctlSuperSpeed').getCharacteristic(C.On).value, false);
  // Used meanwhile: nothing is sent, and the switch goes back.
  const from = (await platform.helper.request('sim', { key: W, action: 'writes' })).writes;
  await handler.services.get('ctlSuperSpeed').getCharacteristic(C.On).handleSetRequest(true);
  await handler.controlJob;
  assert.equal((await platform.helper.request('sim', { key: W, action: 'writes' })).writes, from);
  await waitFor(() => handler.services.get('ctlSuperSpeed').getCharacteristic(C.On).value === false);
});

test('in Auto mode a refused WindFree is not sent a second time, and the log says why', async (t) => {
  const lines = [];
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  t.after(() => platform.stop());
  await online(platform);
  const { handler } = platform.devices.get(DI);
  const warn = platform.log.warn;
  platform.log.warn = (m) => { lines.push(m); };
  t.after(() => { platform.log.warn = warn; });
  handler.log = platform.log;
  const C = platform.api.hap.Characteristic;
  const sim = (action, value, extra = {}) => platform.helper.request('sim', { key: DI, action, value, ...extra });
  await sim('remote', undefined, { path: ['power', 'vs', '0'], body: { 'x.com.samsung.da.power': 'On' } });
  await sim('remote', undefined, { path: ['mode', 'vs', '0'], body: { 'x.com.samsung.da.modes': ['Auto'] } });
  await platform.helper.request('refresh', { key: DI });
  await waitFor(() => handler.model.state.mode === 'auto' && handler.model.state.power, 6000);
  const from = (await sim('writes')).writes;
  await sim('refuse', 'once');
  await handler.services.get('windFree').getCharacteristic(C.On).handleSetRequest(true).catch(() => {});
  await waitFor(() => lines.some((m) => m.includes('Auto mode')), 6000);
  assert.equal((await sim('writes')).writes - from, 1);
});

test('a washer tile name with a "+" kept in the cache by an older version is put right at the next start', async () => {
  const W = fixture('washer_topload').identity.di;
  const storage = tmpDir();
  const devices = [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }];
  const config = { devices: [{ host: '10.0.0.9', name: 'Washer', features: { ctlCourse: true } }] };
  const first = await boot({ storage, devices, config });
  await online(first.platform, W);
  const all = () => first.api.registered.map((r) => r.accessory);
  await waitFor(() => all().some((a) => a.services.some((x) => x.subtype === 'ctlCourse:08')));
  const cached = all();
  const rinse = cached.flatMap((a) => a.services).find((x) => x.subtype === 'ctlCourse:08');
  assert.equal(rinse.displayName, 'Rinse and Spin');
  await first.platform.stop();
  rinse.displayName = 'Course Rinse + Spin'; // as cached before 1.9.0-beta.8
  const second = await boot({ storage, devices, config, cached });
  await online(second.platform, W);
  assert.equal(rinse.displayName, 'Rinse and Spin');
  await second.platform.stop();
});

test('filter alert: a sensor that is on while the filter needs cleaning, only when ticked, and the log says it once', async (t) => {
  const lines = [];
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', features: { filterAlert: true } }] } });
  t.after(() => platform.stop());
  await online(platform);
  const { handler } = platform.devices.get(DI);
  const C = platform.api.hap.Characteristic;
  const info = handler.log.info;
  handler.log = { ...handler.log, info: (m) => { lines.push(m); info?.call(handler.log, m); } };
  const sensor = handler.services.get('filterAlert');
  assert.ok(sensor, 'the sensor is there when ticked');
  assert.equal(sensor.getCharacteristic(C.OccupancyDetected).value, 0);
  const sim = (path, body) => platform.helper.request('sim', { key: DI, action: 'remote', path, body });
  await sim(['filter', 'airdustfilter', 'vs', '0'], { 'x.com.samsung.da.filterStatus': 'Wash' });
  await platform.helper.request('refresh', { key: DI });
  await waitFor(() => sensor.getCharacteristic(C.OccupancyDetected).value === 1, 6000);
  assert.equal(handler.services.get('filter').getCharacteristic(C.FilterChangeIndication).value, 1); // Eve says the same
  await sim(['filter', 'airdustfilter', 'vs', '0'], { 'x.com.samsung.da.filterStatus': 'Normal' });
  await platform.helper.request('refresh', { key: DI });
  await waitFor(() => sensor.getCharacteristic(C.OccupancyDetected).value === 0, 6000);
  assert.deepEqual(lines.filter((m) => m.includes('filter')), ['[Bedroom AC] the filter needs cleaning.', '[Bedroom AC] the filter is clean again.'].map((m) => m.replace('Bedroom AC', handler.displayName)));
});

test('filter alert: not there unless ticked', async (t) => {
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  t.after(() => platform.stop());
  await online(platform);
  assert.equal(platform.devices.get(DI).handler.services.has('filterAlert'), false);
});

test('heartbeat: written while the bridge runs, gone when it stops, so the settings page will not delete data under it', async () => {
  const { bridgeRunning } = await import('../src/storage.js');
  const storage = tmpDir();
  const { platform } = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  const paths = pluginPaths(storage);
  assert.equal(bridgeRunning(paths), true);
  assert.equal(bridgeRunning(paths, Date.now() + 10 * 60_000), false, 'a stale heartbeat does not count');
  await platform.stop();
  assert.equal(bridgeRunning(paths), false);
});

async function powerRetryCase(t, refuse) {
  const { AcAccessory } = await import('../src/homekit/acAccessory.js');
  const saved = [AcAccessory.confirmMs, AcAccessory.settleMs, AcAccessory.retryWaitMs];
  AcAccessory.confirmMs = 1500; AcAccessory.settleMs = 1000; AcAccessory.retryWaitMs = 100;
  t.after(() => { [AcAccessory.confirmMs, AcAccessory.settleMs, AcAccessory.retryWaitMs] = saved; });
  // Readings keep coming, as on a real unit, so an unconfirmed command is noticed.
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] },
    overrides: { createHelper: helperFactory([ac('10.0.0.5')], { FAKE_POLL_MS: '300' }) } });
  t.after(() => platform.stop());
  await online(platform);
  const { handler, link } = platform.devices.get(DI);
  const C = platform.api.hap.Characteristic;
  const outcomes = [];
  const availability = [];
  link.on('availability', (on, err) => availability.push([on, err]));
  link.on('commandOutcome', (o) => outcomes.push(o));
  const lines = [];
  const info = handler.log.info;
  handler.log.info = (m) => { lines.push(m); return info.call(handler.log, m); };
  const writes = async () => (await platform.helper.request('sim', { key: DI, action: 'writes' })).writes;
  const wasOn = handler.model.state.power;
  const before = await writes();
  if (refuse) { await platform.helper.request('sim', { key: DI, action: 'refuse', value: refuse }); }
  const fan = handler.services.get('fan').getCharacteristic(C.Active);
  const target = handler.services.get('thermostat').getCharacteristic(C.TargetHeatingCoolingState);
  await (wasOn ? target.handleSetRequest(C.TargetHeatingCoolingState.OFF) : fan.handleSetRequest(1));
  await waitFor(() => handler.model.state.power === !wasOn, 8000);
  await new Promise((r) => setTimeout(r, 2000));
  return { outcomes, lines, sent: (await writes()) - before, platform, availability };
}

test('power: a good link sends one command and nothing more, so nothing waits on a retry', async (t) => {
  const { outcomes, sent } = await powerRetryCase(t, null);
  assert.equal(sent, 1);
  assert.deepEqual(outcomes, []);
});

test('power: accepted but not carried out is sent once more by itself, and the day\'s line counts it', async (t) => {
  const { outcomes, lines, sent, platform } = await powerRetryCase(t, 'ignore-once');
  assert.equal(sent, 2, 'sent once more, not again and again');
  assert.deepEqual(outcomes, ['retried-ok']);
  assert.ok(lines.some((m) => /did not apply it; sending it once more/.test(m)));
  assert.ok(lines.some((m) => /carried out on the second try/.test(m)));
  const report = platform.drops.report().join('\n');
  assert.match(report, /power command that did not go through the first time: 1 \(1 worked when sent again\)/);
});

test('power: a second try confirmed by a reading before its slow answer is logged and counted once', async (t) => {
  const { AcAccessory } = await import('../src/homekit/acAccessory.js');
  const saved = [AcAccessory.confirmMs, AcAccessory.settleMs, AcAccessory.retryWaitMs];
  AcAccessory.confirmMs = 1500; AcAccessory.settleMs = 1000; AcAccessory.retryWaitMs = 100;
  t.after(() => { [AcAccessory.confirmMs, AcAccessory.settleMs, AcAccessory.retryWaitMs] = saved; });
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] },
    overrides: { createHelper: helperFactory([ac('10.0.0.5')], { FAKE_POLL_MS: '100' }) } });
  t.after(() => platform.stop());
  await online(platform);
  const { handler, link } = platform.devices.get(DI);
  const C = platform.api.hap.Characteristic;
  const outcomes = [];
  link.on('commandOutcome', (o) => outcomes.push(o));
  const lines = [];
  const info = handler.log.info;
  handler.log.info = (m) => { lines.push(m); return info.call(handler.log, m); };
  const sim = (action, value) => platform.helper.request('sim', { key: DI, action, value });
  const wasOn = handler.model.state.power;
  const before = (await sim('writes')).writes;
  await sim('refuse', 'ignore-once');
  const fan = handler.services.get('fan').getCharacteristic(C.Active);
  const target = handler.services.get('thermostat').getCharacteristic(C.TargetHeatingCoolingState);
  await (wasOn ? target.handleSetRequest(C.TargetHeatingCoolingState.OFF) : fan.handleSetRequest(1));
  await waitFor(async () => (await sim('writes')).writes === before + 1, 4000);
  // The second try is carried out at once, a reading shows it, and only then is it acknowledged.
  await sim('slowAck', 900);
  await waitFor(() => handler.model.state.power === !wasOn, 8000);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal((await sim('writes')).writes - before, 2);
  assert.deepEqual(outcomes, ['retried-ok']);
  assert.equal(lines.filter((m) => /carried out on the second try/.test(m)).length, 1);
  const report = platform.drops.report().join('\n');
  assert.match(report, /power command that did not go through the first time: 1 \(1 worked when sent again\)/);
});

test('power: changed at the remote while the second try waits, the plugin does not overrule it', async (t) => {
  const { AcAccessory } = await import('../src/homekit/acAccessory.js');
  const saved = [AcAccessory.confirmMs, AcAccessory.settleMs, AcAccessory.retryWaitMs];
  AcAccessory.confirmMs = 1500; AcAccessory.settleMs = 1000; AcAccessory.retryWaitMs = 100;
  t.after(() => { [AcAccessory.confirmMs, AcAccessory.settleMs, AcAccessory.retryWaitMs] = saved; });
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] },
    overrides: { createHelper: helperFactory([ac('10.0.0.5')], { FAKE_POLL_MS: '300' }) } });
  t.after(() => platform.stop());
  await online(platform);
  const { handler, link } = platform.devices.get(DI);
  const C = platform.api.hap.Characteristic;
  const outcomes = [];
  link.on('commandOutcome', (o) => outcomes.push(o));
  const lines = [];
  const info = handler.log.info;
  handler.log.info = (m) => { lines.push(m); return info.call(handler.log, m); };
  const writes = async () => (await platform.helper.request('sim', { key: DI, action: 'writes' })).writes;
  const wasOn = handler.model.state.power;
  const first = await writes();
  await platform.helper.request('sim', { key: DI, action: 'refuse', value: 'ignore-once' });
  const fan = handler.services.get('fan').getCharacteristic(C.Active);
  const target = handler.services.get('thermostat').getCharacteristic(C.TargetHeatingCoolingState);
  await (wasOn ? target.handleSetRequest(C.TargetHeatingCoolingState.OFF) : fan.handleSetRequest(1));
  // Someone reaches for the remote before the plugin's second try.
  await platform.helper.request('sim', { key: DI, action: 'remote', path: ['mode', 'convenient', 'vs', '0'], body: { [`${V}modes`]: 'Quiet' } });
  await waitFor(() => lines.some((m) => /not sent again: the appliance was changed meanwhile/.test(m)), 8000);
  assert.equal((await writes()) - first, 1, 'nothing sent over the remote');
  assert.equal(handler.model.state.power, wasOn);
  assert.deepEqual(outcomes, ['not-carried']);
});

test('power: a timeout is sent once more by itself, once the appliance answers', async (t) => {
  const { outcomes, lines, sent, availability } = await powerRetryCase(t, 'timeout-once');
  assert.equal(sent, 2, 'the first timed out, the second went through; no third');
  // A short silence is not shown: the next reading comes well within the grace, so the tiles never
  // flicker to "No Response"; the power command is still sent once more.
  assert.deepEqual(availability, []);
  assert.deepEqual(outcomes, ['retried-ok']);
  assert.ok(lines.some((m) => /did not get through .*sending it once more/.test(m)));
});

test('washer groups as round buttons: outlets on their own accessories, switches again when set back', async (t) => {
  const W = fixture('washer_topload').identity.di;
  const devices = [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }];
  const entry = (switchShape) => ({ devices: [{ host: '10.0.0.9', id: W, name: 'Washer', switchShape, features: { ctlRinse: true, ctlSuperSpeed: true } }] });
  const round = await boot({ devices, config: entry('round') });
  await online(round.platform, W);
  const S = round.platform.api.hap.Service; const C = round.platform.api.hap.Characteristic;
  const cached = round.platform.api.registered.map((r) => r.accessory);
  const kinds = (accs) => Object.fromEntries(accs.filter((a) => a.displayName !== 'Washer').map((a) => [a.displayName,
    [...new Set(a.services.filter((x) => x.subtype).map((x) => (x.UUID === S.Outlet.UUID ? 'outlet' : x.UUID === S.Switch.UUID ? 'switch' : 'other')))]]));
  assert.deepEqual(kinds(cached), { 'Washer Rinse': ['outlet'], 'Washer Options': ['outlet'] });
  const h = round.platform.devices.get(W).handler;
  assert.equal(h.services.get('ctlSuperSpeed').getCharacteristic(C.OutletInUse).value, true);
  assert.equal(h.services.get('ctlRinse:1').getCharacteristic(C.On).value, true, 'the current value is shown on its outlet');
  // The washer's own accessory keeps no outlet: round buttons are only for groups of their own.
  assert.equal(h.accessory.services.some((x) => x.UUID === S.Outlet.UUID), false);
  await round.platform.stop();
  const back = await boot({ storage: round.storage, devices, config: entry('rect'), cached });
  t.after(() => back.platform.stop());
  await online(back.platform, W);
  assert.deepEqual(kinds(cached), { 'Washer Rinse': ['switch'], 'Washer Options': ['switch'] });
  assert.equal(back.platform.api.unregistered.length, 0, 'the groups stay; only the kind of their buttons changes');
});

test('air conditioner style, not chosen: a new setup shows air conditioners, a setup from before keeps thermostats', async () => {
  const storage = tmpDir();
  const conf = { acStyle: undefined, devices: [{ host: '10.0.0.5', id: DI, name: 'Bedroom' }] };
  const old = await boot({ storage, devices: [ac('10.0.0.5')], config: { ...conf, acStyle: 'thermostat' } });
  await online(old.platform);
  const cachedAccessory = old.api.registered[0].accessory;
  await old.platform.stop();

  const fresh = await boot({ storage: tmpDir(), devices: [ac('10.0.0.5')], config: conf });
  await online(fresh.platform);
  const S = fresh.api.hap.Service;
  assert.ok(fresh.platform.devices.get(DI).handler.services.has('heaterCooler'));
  assert.equal(fresh.api.registered[0].accessory.getService(S.Thermostat), undefined);
  await fresh.platform.stop();

  const upgraded = await boot({ storage, devices: [ac('10.0.0.5')], config: conf, cached: [cachedAccessory] });
  await online(upgraded.platform);
  assert.ok(upgraded.platform.devices.get(DI).handler.services.has('thermostat'));
  const saved = JSON.parse(fs.readFileSync(pluginPaths(storage).acStyle, 'utf8'));
  assert.deepEqual(saved, { style: 'thermostat', chosen: false, fromBefore: true });
  await upgraded.platform.stop();

  const chosen = await boot({ storage, devices: [ac('10.0.0.5')], config: { ...conf, acStyle: 'heaterCooler' }, cached: [cachedAccessory] });
  await online(chosen.platform);
  assert.ok(chosen.platform.devices.get(DI).handler.services.has('heaterCooler'));
  assert.equal(cachedAccessory.getService(chosen.api.hap.Service.Thermostat), undefined, 'the thermostat tile is replaced, not doubled');
  await chosen.platform.stop();
});

test('the daily line says how many files the plugin wrote, by kind, then counts again', async () => {
  const { diskLine } = await import('../src/platform.js');
  const { diskWrites, writeJson } = await import('../src/storage.js');
  const os = await import('node:os');
  const p = await import('node:path');
  const dir = p.join(os.tmpdir(), `sl-disk-${process.pid}`);
  Object.assign(diskWrites, { readings: 0, heartbeat: 0, other: 0, bytes: 0, since: Date.now() - 2 * 3_600_000 });
  writeJson(p.join(dir, 'state', 'a.json'), { x: 1 });
  writeJson(p.join(dir, 'state', 'a.json'), { x: 2 });
  writeJson(p.join(dir, 'running.json'), { at: 1 });
  writeJson(p.join(dir, 'names.json'), {});
  const line = diskLine();
  assert.match(line, /files written in the last 2\.0 h: 4 \(2 an hour; readings 2, running check 1, other 1;/);
  assert.equal(diskWrites.readings + diskWrites.heartbeat + diskWrites.other, 0);
});

test('options saved while the bridge runs: an air conditioner gets or loses the tiles at once, no restart', async (t) => {
  const fsm = await import('node:fs');
  const p = await import('node:path');
  const storage = tmpDir();
  const configPath = p.join(storage, 'config.json');
  const block = { platform: PLATFORM_NAME, name: 'Samsung Local', acStyle: 'thermostat', devices: [{ host: '10.0.0.5', id: DI, name: 'Test AC', features: { beep: false } }] };
  fsm.writeFileSync(configPath, JSON.stringify({ platforms: [block] }));
  const saved = SamsungLocalPlatform.configWatchMs;
  SamsungLocalPlatform.configWatchMs = 40;
  t.after(() => { SamsungLocalPlatform.configWatchMs = saved; });
  const { platform, api } = await boot({ storage, devices: [ac('10.0.0.5')], config: block, overrides: { configPath } });
  t.after(() => platform.stop());
  await online(platform);
  const { handler, accessory } = platform.devices.get(DI);
  assert.ok(!handler.services.has('beep'));
  const updates = api.updated?.length ?? 0;
  quietLog.lines.length = 0;
  await new Promise((r) => setTimeout(r, 50)); // a later modification time than the first write
  block.devices[0].features = { beep: true };
  fsm.writeFileSync(configPath, JSON.stringify({ platforms: [block] }));
  await waitFor(() => handler.services.has('beep'), 3000);
  assert.ok(accessory.services.some((s) => s.subtype === 'sl-beep'), 'the tile is on the accessory Apple Home sees');
  assert.ok(quietLog.lines.some(([, m]) => /\[Test AC\] options applied without a restart: added Beep\./.test(m)), JSON.stringify(quietLog.lines));
  const applied = JSON.parse(fsm.readFileSync(p.join(storage, 'samsung-local', 'applied.json'), 'utf8'));
  assert.deepEqual(applied.devices[DI], { added: ['Beep'], removed: [] }, 'the settings page can tell it was applied');
  if (api.updated) { assert.ok(api.updated.length > updates, 'the cache is saved'); }
  await new Promise((r) => setTimeout(r, 50));
  block.devices[0].features = { beep: false };
  block.devices[0].name = 'New name';
  fsm.writeFileSync(configPath, JSON.stringify({ platforms: [block] }));
  await waitFor(() => !handler.services.has('beep'), 3000);
  await waitFor(() => quietLog.lines.some(([, m]) => /apply at the next restart/.test(m)), 3000);
});

test('washer options saved while the bridge runs: tiles and the cycle tile look change at once', async (t) => {
  const fsm = await import('node:fs');
  const p = await import('node:path');
  const W = fixture('washer_topload').identity.di;
  const storage = tmpDir();
  const configPath = p.join(storage, 'config.json');
  const block = { platform: PLATFORM_NAME, name: 'Samsung Local', devices: [{ host: '10.0.0.9', id: W, name: 'Washer', cycleStyle: 'valve', features: { finishedSensor: false } }] };
  fsm.writeFileSync(configPath, JSON.stringify({ platforms: [block] }));
  const saved = SamsungLocalPlatform.configWatchMs;
  SamsungLocalPlatform.configWatchMs = 40;
  t.after(() => { SamsungLocalPlatform.configWatchMs = saved; });
  const { platform } = await boot({ storage, devices: [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }], config: block, overrides: { configPath } });
  t.after(() => platform.stop());
  await online(platform, W);
  const { handler, accessory } = platform.devices.get(W);
  const S = platform.api.hap.Service;
  assert.ok(!handler.services.has('finished'));
  assert.ok(accessory.getServiceById(S.Valve, 'cycle'), 'cycle tile as a valve');
  await new Promise((r) => setTimeout(r, 50));
  block.devices[0].features = { finishedSensor: true };
  block.devices[0].cycleStyle = 'sensor';
  fsm.writeFileSync(configPath, JSON.stringify({ platforms: [block] }));
  await waitFor(() => handler.services.has('finished'), 3000);
  await waitFor(() => !accessory.getServiceById(S.Valve, 'cycle'), 3000);
  assert.ok(quietLog.lines.some(([, m]) => /\[Washer\] options applied without a restart: added .*; removed /.test(m)), JSON.stringify(quietLog.lines.slice(-3)));
});

test('a reading is written at once only when what the page shows changes; drifting parts wait', async () => {
  const { headline } = await import('../src/platform.js');
  const r = (power, temp, watts) => ({ '/power/vs/0': { p: power }, '/temperature/current/0': { t: temp }, '/energy/consumption/vs/0': { w: watts }, '/mode/vs/0': { m: 'Cool' } });
  assert.equal(headline(r('On', 24, 300)), headline(r('On', 25, 410)), 'room temperature and power use drift: not shown first');
  assert.notEqual(headline(r('On', 24, 300)), headline(r('Off', 24, 300)), 'on and off is shown at once');
});

test('readings: an air conditioner\'s minutes on, outdoor and room temperature and filter hours drift; mode and set temperature do not', async () => {
  const { headline } = await import('../src/platform.js');
  const base = fixture('ac_windfree').resources;
  const change = (edit) => { const r = structuredClone(base); edit(r); return headline(r); };
  const words = (r, from, to) => { r['/mode/vs/0'][`${V}options`] = r['/mode/vs/0'][`${V}options`].map((w) => (w === from ? to : w)); };
  const same = headline(base);
  // These moved every minute on a unit that is on, and wrote its file every minute.
  assert.equal(change((r) => words(r, 'DurationOn_0', 'DurationOn_1')), same);
  assert.equal(change((r) => words(r, 'OutdoorTemp_87', 'OutdoorTemp_88')), same);
  assert.equal(change((r) => { r['/temperatures/vs/0'][`${V}items`][0][`${V}current`] = '27.5'; }), same);
  assert.equal(change((r) => { r['/filter/airdustfilter/vs/0'][`${V}filterUsage`] = '42'; }), same);
  // What the page shows still goes at once.
  assert.notEqual(change((r) => { r['/temperatures/vs/0'][`${V}items`][0][`${V}desired`] = '24.0'; }), same);
  assert.notEqual(change((r) => { r['/mode/vs/0'][`${V}modes`] = ['Cool']; }), same);
  assert.notEqual(change((r) => words(r, 'Light_Off', 'Light_On')), same);
});

test('stability figures: written at most once a minute however often they change, and the last ones when the bridge stops', async (t) => {
  const saved = SamsungLocalPlatform.stabilityGapMs;
  SamsungLocalPlatform.stabilityGapMs = 400;
  const write = fs.writeFileSync;
  let writes = 0;
  fs.writeFileSync = function counted(file, ...rest) {
    if (String(file).includes('stability')) { writes += 1; }
    return write.call(this, file, ...rest);
  };
  t.after(() => { SamsungLocalPlatform.stabilityGapMs = saved; fs.writeFileSync = write; });
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', name: 'Majlis AC' }] } });
  t.after(() => platform.stop());
  await online(platform);
  await new Promise((r) => setTimeout(r, 450));
  const before = writes;
  for (let i = 0; i < 20; i += 1) { platform.drops.pause('Majlis AC', 2000); }
  await new Promise((r) => setTimeout(r, 600));
  const burst = writes - before;
  assert.ok(burst >= 1 && burst <= 2, `${burst} writes for 20 changes`);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(writes - before, burst, 'nothing more while nothing changed');
  platform.drops.pause('Majlis AC', 2000);
  await platform.stop();
  assert.equal(writes - before, burst + 1, 'the last figures are written when the bridge stops');
});

// ------------------------------------------------- parts turned off, and the Home app's saved copy

/** Short waits for refreshHome in these tests. */
function quickRefresh(t) {
  const saved = [SamsungLocalPlatform.refreshHoldMs, SamsungLocalPlatform.refreshAfterMs, SamsungLocalPlatform.configWatchMs, SamsungLocalPlatform.refreshQuietMs];
  SamsungLocalPlatform.refreshQuietMs = 0;
  SamsungLocalPlatform.refreshHoldMs = 60;
  SamsungLocalPlatform.refreshAfterMs = 60;
  SamsungLocalPlatform.configWatchMs = 40;
  t.after(() => { [SamsungLocalPlatform.refreshHoldMs, SamsungLocalPlatform.refreshAfterMs, SamsungLocalPlatform.configWatchMs, SamsungLocalPlatform.refreshQuietMs] = saved; });
}
const asked = (why) => quietLog.lines.some(([, m]) => m === `Asking the Home app to read every accessory again (${why}).`);

test('a part turned off is gone before the bridge is shown: removed before the first wait, same accessory and id', async (t) => {
  quickRefresh(t);
  const storage = tmpDir();
  const first = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI, name: 'Bedroom', features: { light: true } }] } });
  await online(first.platform);
  const accessory = first.api.registered[0].accessory;
  const parts = (keys) => keys.map((k) => first.platform.devices.get(DI).handler.services.get(k)).map((s) => `${s.UUID}:${s.subtype}`);
  const off = parts(['windFree', 'light']);
  await first.platform.stop();
  const has = (key) => accessory.services.some((s) => `${s.UUID}:${s.subtype}` === key);
  assert.ok(off.every(has), 'saved with Wind-Free and the display light');

  quietLog.lines.length = 0;
  const api = makeApi(storage);
  const platform = new SamsungLocalPlatform(quietLog, { platform: PLATFORM_NAME, acStyle: 'thermostat', devices: [{ host: '10.0.0.5', id: DI, name: 'Bedroom', features: { windFree: false, light: false } }] }, api,
    { createHelper: helperFactory([ac('10.0.0.5', { reachable: false })]), startGapMs: 0, startSettleMs: 0 });
  t.after(() => platform.stop());
  platform.configureAccessory(accessory);
  const started = platform.start(); // runs up to its first wait, then returns
  assert.ok(!off.some(has), 'gone before anything was awaited, so before Homebridge shows the bridge');
  assert.equal(platform.devices.get(DI).accessory, accessory, 'the same accessory');
  assert.equal(accessory.UUID, api.hap.uuid.generate(UUID_NAMESPACE + DI), 'the same id: its room, name and automations stay');
  assert.ok(accessory.services.some((s) => s.subtype === 'sl-thermostat'), 'the rest stays');
  await started;
  await waitFor(() => asked('parts were removed at start'), 2000);
});

test('nothing turned off at start: the Home app is not asked to read again', async (t) => {
  quickRefresh(t);
  const storage = tmpDir();
  const config = { devices: [{ host: '10.0.0.5', id: DI, name: 'Bedroom' }] };
  const first = await boot({ storage, devices: [ac('10.0.0.5')], config });
  await online(first.platform);
  const accessory = first.api.registered[0].accessory;
  await first.platform.stop();
  quietLog.lines.length = 0;
  const second = await boot({ storage, devices: [ac('10.0.0.5', { reachable: false })], config, cached: [accessory] });
  t.after(() => second.platform.stop());
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!quietLog.lines.some(([, m]) => /^Asking the Home app/.test(m)));
});

test('refreshHome: Hardware Revision added to every bridged accessory, taken away again: two changes, nothing else moves', async (t) => {
  quickRefresh(t);
  const W = fixture('washer_topload').identity.di;
  const { platform, api } = await boot({ devices: [ac('10.0.0.5'), { host: '10.0.0.9', fixture: fixturePath('washer_topload') }],
    config: { devices: [{ host: '10.0.0.5', id: DI }, { host: '10.0.0.9', id: W }] } });
  t.after(() => platform.stop());
  await online(platform);
  await online(platform, W);
  const { Service, Characteristic } = api.hap;
  const accessory = platform.devices.get(DI).accessory;
  const info = accessory.getService(Service.AccessoryInformation);
  // The washer's information already has a hardware revision: it is left exactly as it is.
  const washerInfo = platform.devices.get(W).accessory.getService(Service.AccessoryInformation);
  washerInfo.addCharacteristic(Characteristic.HardwareRevision).updateValue('7.1');
  const shape = (a) => ({ uuid: a.UUID, services: a.services.map((s) => `${s.UUID}:${s.subtype ?? ''}:${s.characteristics.length}`) });
  const before = [accessory, platform.devices.get(W).accessory].map(shape);
  let changes = 0;
  let washerChanges = 0;
  // In the bridge the accessory passes each of these up, and the bridge's configuration number goes up.
  info.on('service-configurationChange', () => { changes += 1; });
  washerInfo.on('service-configurationChange', () => { washerChanges += 1; });
  quietLog.lines.length = 0;
  assert.equal(platform.refreshHome('test'), 1, 'only the accessory without one');
  assert.ok(asked('test'));
  assert.equal(info.getCharacteristic(Characteristic.HardwareRevision).value, '1.0');
  await waitFor(() => !info.testCharacteristic(Characteristic.HardwareRevision), 2000);
  assert.equal(changes, 2, 'added, then removed: the configuration number goes up twice');
  assert.equal(washerChanges, 0);
  assert.equal(washerInfo.getCharacteristic(Characteristic.HardwareRevision).value, '7.1');
  assert.deepEqual([accessory, platform.devices.get(W).accessory].map(shape), before, 'same accessories, ids and parts afterwards');
});

test('refreshHome: a second request within 30 s is ignored', async (t) => {
  quickRefresh(t);
  SamsungLocalPlatform.refreshQuietMs = 30_000;
  const { platform } = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI }] } });
  t.after(() => platform.stop());
  await online(platform);
  quietLog.lines.length = 0;
  assert.equal(platform.refreshHome('first'), 1);
  await new Promise((r) => setTimeout(r, 150)); // after the first one finished
  assert.equal(platform.refreshHome('second'), 0);
  assert.ok(!asked('second'));
});

test('options saved while running: the Home app is asked to read again after a removal, not after an addition', async (t) => {
  quickRefresh(t);
  const fsm = await import('node:fs');
  const p = await import('node:path');
  const storage = tmpDir();
  const configPath = p.join(storage, 'config.json');
  const block = { platform: PLATFORM_NAME, name: 'Samsung Local', acStyle: 'thermostat', devices: [{ host: '10.0.0.5', id: DI, name: 'Test AC', features: { beep: false } }] };
  fsm.writeFileSync(configPath, JSON.stringify({ platforms: [block] }));
  const { platform } = await boot({ storage, devices: [ac('10.0.0.5')], config: block, overrides: { configPath } });
  t.after(() => platform.stop());
  await online(platform);
  const { handler } = platform.devices.get(DI);
  quietLog.lines.length = 0;
  await new Promise((r) => setTimeout(r, 50));
  block.devices[0].features = { beep: true };
  fsm.writeFileSync(configPath, JSON.stringify({ platforms: [block] }));
  await waitFor(() => handler.services.has('beep'), 3000);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!asked('parts were removed'), 'an added tile needs no refresh');
  block.devices[0].features = { beep: false };
  fsm.writeFileSync(configPath, JSON.stringify({ platforms: [block] }));
  await waitFor(() => !handler.services.has('beep'), 3000);
  await waitFor(() => asked('parts were removed'), 2000);
});

test('the settings page button: the file it writes has the running bridge ask the Home app to read again', async (t) => {
  quickRefresh(t);
  const storage = tmpDir();
  const { platform } = await boot({ storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI }] } });
  t.after(() => platform.stop());
  await online(platform);
  quietLog.lines.length = 0;
  await new Promise((r) => setTimeout(r, 50));
  fs.writeFileSync(pluginPaths(storage).homeRefresh, JSON.stringify({ at: Date.now() }));
  await waitFor(() => asked('asked from the settings page'), 3000);
});

test('an appliance named after its accessory was made: the accessory carries the name, also where the Home app lists it', async (t) => {
  // Made before a name was typed: the accessory took the model as its name.
  const first = await boot({ devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5' }] } });
  await waitFor(() => first.api.registered.length === 1);
  const kept = first.api.registered[0].accessory;
  const { Service, Characteristic } = first.api.hap;
  const listed = () => kept.getService(Service.AccessoryInformation).getCharacteristic(Characteristic.Name).value;
  const model = listed();
  assert.notEqual(model, 'Guest AC');
  // A name typed on a tile in the Home app is the owner's and stays.
  const tile = kept.getServiceById(Service.Thermostat, 'sl-thermostat');
  tile.getCharacteristic(Characteristic.ConfiguredName).updateValue('AC');
  await first.platform.stop();

  const second = await boot({ storage: first.storage, devices: [ac('10.0.0.5')], config: { devices: [{ host: '10.0.0.5', id: DI, name: 'Guest AC' }] }, cached: [kept] });
  t.after(() => second.platform.stop());
  assert.equal(kept.displayName, 'Guest AC');
  assert.equal(listed(), 'Guest AC', 'the name the Home app lists when the bridge is added');
  assert.equal(tile.getCharacteristic(Characteristic.ConfiguredName).value, 'AC', 'the name typed in the Home app');
});

test('an air conditioner kept with its fan first is put in order at the start, said once, and not again', async (t) => {
  const made = await boot({ devices: [ac('10.0.0.5')], config: { acStyle: 'heaterCooler', devices: [{ host: '10.0.0.5', name: 'Guest AC' }] } });
  await waitFor(() => made.api.registered.length === 1);
  const kept = made.api.registered[0].accessory;
  await made.platform.stop();
  // As Homebridge kept it from before the air-conditioner style: the climate part last.
  const climate = kept.services.find((s) => s.subtype === 'sl-heaterCooler');
  kept.services.splice(kept.services.indexOf(climate), 1);
  kept.services.push(climate);
  const said = () => quietLog.lines.filter(([, m]) => /climate part is now the first part/.test(m)).length;
  const before = said();
  const second = await boot({ storage: made.storage, devices: [ac('10.0.0.5')], config: { acStyle: 'heaterCooler', devices: [{ host: '10.0.0.5', id: DI, name: 'Guest AC' }] }, cached: [kept] });
  try {
    assert.equal(kept.services[1], climate);
    assert.equal(said(), before + 1);
    assert.ok(second.api.updated.some((list) => list.includes(kept)), 'saved again by Homebridge');
  } finally {
    await second.platform.stop();
  }
  const third = await boot({ storage: made.storage, devices: [ac('10.0.0.5')], config: { acStyle: 'heaterCooler', devices: [{ host: '10.0.0.5', id: DI, name: 'Guest AC' }] }, cached: [kept] });
  t.after(() => third.platform.stop());
  assert.equal(said(), before + 1, 'already in order: nothing said');
});
