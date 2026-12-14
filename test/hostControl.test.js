import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { SamsungLocalPlatform } from '../src/platform.js';
import { HelperClient } from '../src/runtime/helperClient.js';
import { PLATFORM_NAME, PLUGIN_NAME } from '../src/settings.js';
import { DeviceLink } from '../src/deviceLink.js';
import { fixture, fixturePath, here, makeApi, quietLog, tmpDir, waitFor } from './support.js';
import { fakeTv } from './support-tv.js';

DeviceLink.refusedTiming = { freshAfterMs: 0, giveUpMs: 300, longestMs: 300 };
const V = 'x.com.samsung.da.';
const DI = fixture('ac_windfree').identity.di;
const W = fixture('washer_topload').identity.di;

function helperFactory(devices) {
  return () => new HelperClient({
    command: process.execPath,
    args: [path.join(here, 'fakeHelper.js')],
    env: { FAKE_DEVICES: JSON.stringify(devices), FAKE_POLL_MS: '60' },
    restartDelaysMs: [100],
    log: quietLog,
  });
}

/** The app's side: globalThis.easyBridge with register(), as Easy Bridge puts it before the plugin loads. */
function fakeApp() {
  const app = { registered: [] };
  globalThis.easyBridge = { register: (name, provider) => app.registered.push({ name, provider }) };
  return app;
}

/** A platform started the way Homebridge starts it: by the didFinishLaunching event. */
function launch({ devices, config, overrides = {} }) {
  const api = makeApi(tmpDir());
  const platform = new SamsungLocalPlatform(quietLog, { platform: PLATFORM_NAME, acStyle: 'thermostat', ...config }, api,
    { startGapMs: 0, startSettleMs: 0, ...(devices ? { createHelper: helperFactory(devices) } : {}), ...overrides });
  api.emit('didFinishLaunching');
  return { api, platform };
}

const online = (platform, id) => waitFor(() => platform.devices.get(id)?.link.online && platform.devices.get(id).link.resources, 15_000);
const feature = (device, key) => device.features.find((f) => f.key === key);

test('Easy Bridge absent (plain Homebridge): nothing is registered, nothing is watched, the plugin runs as before', async (t) => {
  delete globalThis.easyBridge;
  const before = quietLog.lines.length;
  const { api, platform } = launch({ devices: [{ host: '10.0.0.5', fixture: fixturePath('ac_windfree') }], config: { devices: [{ host: '10.0.0.5', name: 'Majlis AC' }] } });
  t.after(() => platform.stop());
  await online(platform, DI);
  await waitFor(() => api.registered.length === 1);
  // Nothing follows the appliance's link for it: only the plugin's own listeners are there.
  const { link } = platform.devices.get(DI);
  const own = link.listenerCount('update');
  globalThis.easyBridge = { register: () => assert.fail('registered after launch') };
  link.emit('update', link.resources);
  assert.equal(link.listenerCount('update'), own);
  delete globalThis.easyBridge;
  assert.equal(globalThis.easyBridge, undefined, 'the plugin never creates the object itself');
  assert.equal(platform.devices.get(DI).handler.services.has('thermostat'), true);
  assert.ok(!quietLog.lines.slice(before).some(([, line]) => /easy bridge/i.test(String(line))));
});

test('Easy Bridge: an air conditioner lists every control it has, in Home or not, and sets them through the tiles\' commands', async (t) => {
  const app = fakeApp();
  const { platform } = launch({ devices: [{ host: '10.0.0.5', fixture: fixturePath('ac_windfree') }], config: { devices: [{ host: '10.0.0.5', name: 'Majlis AC' }] } });
  t.after(() => { platform.stop(); delete globalThis.easyBridge; });
  assert.equal(app.registered.length, 1);
  assert.equal(app.registered[0].name, 'homebridge-samsung-local');
  const { provider } = app.registered[0];
  await online(platform, DI);
  const { link, accessory, handler } = platform.devices.get(DI);

  // Read from the state the plugin holds: listing sends nothing to the appliance.
  const asked = [];
  const request = platform.helper.request.bind(platform.helper);
  platform.helper.request = (...args) => { asked.push(args[0]); return request(...args); };
  const [ac] = await provider.list();
  platform.helper.request = request;
  assert.deepEqual(asked, []);

  assert.equal(ac.id, DI);
  assert.equal(ac.name, 'Majlis AC');
  assert.equal(ac.uuid, accessory.UUID);
  assert.equal(ac.online, true);
  assert.deepEqual(feature(ac, 'power'), { key: 'power', label: 'Power', type: 'bool', value: false, inHome: true, group: 'main' });
  assert.deepEqual(feature(ac, 'mode').options.map((o) => o.value), ['cool', 'heat', 'auto', 'dry', 'fan']);
  assert.equal(feature(ac, 'mode').options.find((o) => o.value === 'fan').label, 'Purify');
  assert.deepEqual(feature(ac, 'fan').options.map((o) => o.label), ['Auto', 'Low', 'Medium', 'High', 'Turbo']);
  assert.equal(feature(ac, 'targetTemperature').unit, '°C');
  assert.equal(feature(ac, 'windFree').inHome, true);
  assert.equal(feature(ac, 'sleep').inHome, false, 'Sleep is off in the settings, so not in Home, yet listed');
  assert.equal(feature(ac, 'sleep').label, 'Sleep');
  assert.equal(feature(ac, 'smart').label, 'Eco');
  assert.equal(feature(ac, 'outdoorTemperature').type, 'reading');
  assert.equal(feature(ac, 'outdoorTemperature').readOnly, true);
  assert.equal(feature(ac, 'energyKWh').unit, 'kWh');
  assert.equal(feature(ac, 'comfort'), undefined, 'what the unit does not have is not listed');
  for (const f of ac.features) {
    assert.ok(['bool', 'enum', 'number', 'reading'].includes(f.type), f.key);
    assert.equal(typeof f.inHome, 'boolean', f.key);
  }

  const changed = [];
  const stop = provider.onChange((id) => changed.push(id));

  // A setting that is not in Home goes the same way as a tile would send it.
  assert.equal(await provider.set(DI, 'fan', 'turbo'), 'turbo');
  await waitFor(() => link.resources['/wind/strength/vs/0'][`${V}modes`] === '4');
  assert.equal(handler.model.state.fan, 'turbo');
  await waitFor(() => changed.includes(DI));

  // A mode while the unit is off: switched on, then the mode, as from the thermostat tile.
  assert.equal(await provider.set(DI, 'mode', 'cool'), 'cool');
  await waitFor(() => handler.model.state.power === true && handler.model.state.mode === 'cool');

  // A temperature between steps is put on the unit's step and kept in its range.
  await provider.set(DI, 'targetTemperature', 22.4);
  await waitFor(() => handler.model.state.targetTemperature === 22);
  await provider.set(DI, 'targetTemperature', 99);
  await waitFor(() => handler.model.state.targetTemperature === feature(ac, 'targetTemperature').max);

  // Sleep, not in Home: sent all the same.
  assert.equal(await provider.set(DI, 'sleep', true), true);
  await waitFor(() => handler.model.state.preset === 'sleep');

  // Asking for what the unit already has sends nothing, as from a tile.
  const sent = [];
  const plain = platform.helper.request.bind(platform.helper);
  platform.helper.request = (op, ...rest) => { sent.push(op); return plain(op, ...rest); };
  assert.equal(await provider.set(DI, 'sleep', true), true);
  assert.equal(await provider.set(DI, 'fan', 'turbo'), 'turbo');
  platform.helper.request = plain;
  assert.deepEqual(sent.filter((op) => op === 'write'), []);

  // Clear errors.
  await assert.rejects(provider.set(DI, 'humidity', 50), /reading and cannot be set/);
  await assert.rejects(provider.set(DI, 'nothing', 1), /not a control of Majlis AC/);
  await assert.rejects(provider.set(DI, 'fan', 'hurricane'), /takes one of: auto, low, medium, high, turbo/);
  await assert.rejects(provider.set(DI, 'power', 'on'), /takes true or false/);
  await assert.rejects(provider.set('no-such-id', 'power', true), /No device with id "no-such-id"/);

  // Away: the last known state is listed, and a command says the unit is not reachable.
  link.online = false;
  link.emit('availability', false, null);
  const [away] = await provider.list();
  assert.equal(away.online, false);
  assert.equal(feature(away, 'fan').value, 'turbo');
  await assert.rejects(provider.set(DI, 'power', false), /not reachable right now/);

  stop();
  const count = changed.length;
  link.emit('update', link.resources);
  assert.equal(changed.length, count, 'no call after the app stopped listening');
});

test('Easy Bridge: a washer lists its readings and every control it has, and a choice goes as the switches send it', async (t) => {
  const { WasherAccessory } = await import('../src/homekit/washerAccessory.js');
  WasherAccessory.controlWaitMs = 200;
  const app = fakeApp();
  const { platform } = launch({ devices: [{ host: '10.0.0.9', fixture: fixturePath('washer_topload') }], config: { devices: [{ host: '10.0.0.9', name: 'Washer' }] } });
  t.after(() => { platform.stop(); delete globalThis.easyBridge; });
  const { provider } = app.registered[0];
  await online(platform, W);
  const { link, handler } = platform.devices.get(W);
  const [washer] = await provider.list();
  assert.equal(washer.id, W);
  assert.equal(feature(washer, 'cycle').value, 'idle');
  assert.equal(feature(washer, 'cycle').type, 'reading');
  assert.equal(feature(washer, 'energyKWh').value, 1190.4);
  // No control trial is ticked in the settings: none is in Home, all are listed.
  const spin = feature(washer, 'ctlSpin');
  assert.equal(spin.inHome, false);
  assert.equal(spin.value, 'Medium');
  assert.deepEqual(spin.options.map((o) => o.label), ['Rinse Hold', 'Extra Low', 'Low', 'Medium', 'High', 'Extra High']);
  assert.equal(feature(washer, 'ctlStop').type, 'bool');
  assert.equal(handler.services.has('ctlSpin'), false);

  assert.equal(await provider.set(W, 'ctlSpin', 'ExtraLow'), 'ExtraLow');
  await waitFor(() => link.resources['/washer/vs/0'][`${V}spinLevel`] === 'ExtraLow');
  await assert.rejects(provider.set(W, 'ctlSpin', 'Spin Cycle'), /takes one of/);
  await assert.rejects(provider.set(W, 'cycle', 'running'), /reading and cannot be set/);
  // Still nothing added to Home by it.
  assert.equal([...handler.services.keys()].some((k) => String(k).startsWith('ctlSpin')), false);
});

test('Easy Bridge: a TV lists power, mute, volume, channel and its inputs, and they go as the tile sends them', async (t) => {
  const tv = await fakeTv();
  const app = fakeApp();
  const { platform } = launch({
    config: { devices: [{ host: '127.0.0.1', id: 'tv-tv-test-1', type: 'tv', tvMode: 'tile', name: 'Majlis TV' }] },
    overrides: { tv: { ports: { ...tv.ports, screenPort: tv.screenPort ?? 1 }, pollMs: 60 }, appleRemote: { advertise: false },
      createHelper: () => { throw new Error('a TV must not need the Python helper'); } },
  });
  t.after(() => { platform.stop(); tv.close(); delete globalThis.easyBridge; });
  const { provider } = app.registered[0];
  await waitFor(() => platform.tvs?.[0]?.on === true);
  const handler = platform.tvs[0];
  const changed = [];
  provider.onChange((id) => changed.push(id));
  const [entry] = await provider.list();
  assert.equal(entry.id, 'tv-tv-test-1');
  assert.equal(entry.uuid, handler.accessory.UUID);
  assert.deepEqual(entry.features.map((f) => f.key), ['power', 'mute', 'volumeStep', 'channel', 'input']);
  assert.equal(feature(entry, 'power').value, true);
  assert.deepEqual(feature(entry, 'input').options.map((o) => o.label), ['TV', 'HDMI', 'Sources', 'Home']);

  await provider.set('tv-tv-test-1', 'volumeStep', 'up');
  await provider.set('tv-tv-test-1', 'channel', 'down');
  assert.equal(await provider.set('tv-tv-test-1', 'input', 3), 3);
  assert.equal(await provider.set('tv-tv-test-1', 'mute', true), true);
  await waitFor(() => tv.keys.length === 4);
  assert.deepEqual(tv.keys, ['KEY_VOLUP', 'KEY_CHDOWN', 'KEY_SOURCE', 'KEY_MUTE']);
  assert.equal(handler.services.get('tv').getCharacteristic(platform.api.hap.Characteristic.ActiveIdentifier).value, 3);
  assert.equal(await provider.set('tv-tv-test-1', 'power', false), false);
  await waitFor(() => tv.keys.includes('KEY_POWER'));
  assert.ok(changed.includes('tv-tv-test-1'));
  await assert.rejects(provider.set('tv-tv-test-1', 'input', 9), /takes one of: 1, 2, 3, 4/);
});
