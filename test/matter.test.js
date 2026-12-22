import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { SamsungLocalPlatform } from '../src/platform.js';
import { HelperClient } from '../src/runtime/helperClient.js';
import { PLATFORM_NAME, UUID_NAMESPACE } from '../src/settings.js';
import { pluginPaths, readJson } from '../src/storage.js';
import { DeviceLink } from '../src/deviceLink.js';
import { realMatter } from './support-matter.js';
import { fakeTv } from './support-tv.js';
import { fixture, fixturePath, here, makeApi, quietLog, tmpDir, waitFor } from './support.js';

DeviceLink.refusedTiming = { freshAfterMs: 0, giveUpMs: 300, longestMs: 300 };
const V = 'x.com.samsung.da.';
const idOf = (name) => fixture(name).identity.di;
const AC = idOf('ac_windfree');

let real;
// Where the Matter server cannot be built at all (no network stack for it), these are skipped
// and said so, rather than failed for a reason that is not the plugin's.
// On GitHub they must run: there, a server that cannot be built fails the run instead.
before(async () => { real = await realMatter(tmpDir()).catch((err) => { if (process.env.CI) { throw err; } return null; }); });
after(async () => { await real?.stop(); });
// One Matter server for every test, as one bridge has one: emptied between tests.
// An air conditioner brings several accessories, and the last of them may land after the test is
// done: the server is emptied until it stays empty, so the next test starts clean.
afterEach(async () => {
  for (let quiet = 0, round = 0; quiet < 2 && round < 20; round += 1) {
    const left = real?.server.getAccessories() ?? [];
    if (left.length) {
      quiet = 0;
      await real.server.unregisterPlatformAccessories('x', 'y', left);
    } else {
      quiet += 1;
    }
    await new Promise((r) => { setTimeout(r, 150); });
  }
});

const helper = (devices) => () => new HelperClient({
  command: process.execPath, args: [path.join(here, 'fakeHelper.js')],
  env: { FAKE_DEVICES: JSON.stringify(devices), FAKE_POLL_MS: '60' }, restartDelaysMs: [100], log: quietLog,
});

/** One appliance from a fixture, on a bridge with or without Matter. */
async function open(name, { via, extra = {}, withMatter = true, config = {}, storage = tmpDir(), cached = [], keptMatter = [], reachable = true, log = quietLog, file = null } = {}) {
  const api = makeApi(storage);
  if (withMatter) {
    Object.defineProperty(api, 'matter', { value: real.matter, configurable: true });
    api.isMatterEnabled = () => true;
  }
  const id = idOf(name);
  const platform = new SamsungLocalPlatform(log,
    { platform: PLATFORM_NAME, ...(via ? { via } : {}), ...config, devices: [{ host: '10.0.0.5', id, name: 'Unit', ...extra }] }, api,
    { createHelper: helper([{ host: '10.0.0.5', fixture: file ?? fixturePath(name), reachable }]), startGapMs: 0, startSettleMs: 0, matterSweepMs: 20, matterRetryMs: 50 });
  cached.forEach((a) => platform.configureAccessory(a));
  keptMatter.forEach((a) => platform.configureMatterAccessory(a));
  await platform.start();
  if (reachable) {
    await waitFor(() => platform.devices.get(id)?.link.online && platform.devices.get(id).link.resources);
  }
  await new Promise((r) => { setTimeout(r, 120); });
  const device = platform.devices.get(id);
  const at = (part, key = id) => platform.matterSide?.where(key, part) ?? {};
  return {
    api, platform, id, device, at, storage,
    state: (part, cluster, key) => real.server.getAccessoryState(at(part, key).uuid, cluster, at(part, key).partId),
    set: (part, cluster, attributes, key) => real.server.updateAccessoryState(at(part, key).uuid, cluster, attributes, at(part, key).partId, { callHandlers: true }),
    // matter.js refuses a command on a part whose state the plugin is writing at that very moment
    // ("Cannot lock … synchronously"): the publish run of 2.0.30 failed on it once. The test sends it
    // again a moment later, as a phone would; any other refusal still fails the test.
    command: async (part, cluster, name, args, key) => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await real.server.triggerCommand(at(part, key).uuid, cluster, name, args, at(part, key).partId);
        } catch (error) {
          if (attempt >= 3 || !/Cannot lock .* synchronously/.test(String(error?.message))) { throw error; }
          await new Promise((r) => { setTimeout(r, 200); });
        }
      }
    },
    resources: () => device.link.resources,
  };
}
const shape = (api) => api.registered.map((r) => [r.accessory.UUID, r.accessory.services.map((s) => `${s.UUID}/${s.subtype ?? ''}`).sort()]);
const matterWarnings = () => quietLog.lines.filter(([level, m]) => level === 'warn' && /Matter/.test(m));
const skipped = (t) => { if (!real) { assert.ok(!process.env.CI, 'the Matter tests must run on GitHub'); t.skip('the Matter server could not be built here'); } return !real; };

test('HomeKit is the same with Matter switched on for the bridge and the choice left on HomeKit', async (t) => {
  if (skipped(t)) { return; }
  const plain = await open('ac_windfree', { withMatter: false });
  t.after(() => plain.platform.stop());
  const withMatter = await open('ac_windfree');
  t.after(() => withMatter.platform.stop());
  assert.deepEqual(shape(withMatter.api), shape(plain.api));
  assert.equal(real.server.getAccessories().length, 0, 'nothing over Matter until it is chosen');
  assert.equal(readJson(pluginPaths(withMatter.storage).running).matter, true, 'the settings page is told Matter is on for this bridge');
  assert.equal(readJson(pluginPaths(plain.storage).running).matter, false);
});

test('an air conditioner both ways: a thermostat with Auto as the standard has it, one state, HomeKit untouched', async (t) => {
  if (skipped(t)) { return; }
  quietLog.lines.length = 0;
  const plain = await open('ac_windfree', { withMatter: false });
  t.after(() => plain.platform.stop());
  const ac = await open('ac_windfree', { via: 'both' });
  t.after(() => ac.platform.stop());
  assert.deepEqual(shape(ac.api), shape(plain.api), 'HomeKit holds exactly what it holds without Matter');
  await waitFor(() => ac.state('climate', 'thermostat')?.occupiedCoolingSetpoint === 2600);
  const th = ac.state('climate', 'thermostat');
  assert.equal(th.systemMode, 0, 'the unit is off');
  assert.equal(th.occupiedHeatingSetpoint, 2600, 'both setpoints are the unit\'s one temperature');
  assert.equal(th.minSetpointDeadBand, 0, 'with no gap between them');
  assert.equal(th.controlSequenceOfOperation, 4);
  assert.equal(th.localTemperature, 2700);
  assert.deepEqual([th.minCoolSetpointLimit, th.maxCoolSetpointLimit], [1600, 3000]);
  // The air conditioner, with its fan inside it, is one accessory; the other parts are accessories of their own.
  assert.ok(ac.at('climate').partId);
  assert.equal(ac.at('fan').uuid, undefined, 'the fan speed is part of the air conditioner');

  // Cool from Matter: the unit switches on in Cool, and HomeKit shows the same.
  await ac.set('climate', 'thermostat', { systemMode: 3 });
  await waitFor(() => ac.resources()['/power/vs/0'][`${V}power`] === 'On' && ac.resources()['/mode/vs/0'][`${V}modes`][0] === 'Cool');
  await waitFor(() => ac.state('climate', 'thermostat').systemMode === 3);
  const C = ac.api.hap.Characteristic;
  await waitFor(() => ac.device.handler.services.get('heaterCooler').getCharacteristic(C.Active).value === 1);
  // The temperature, from either setpoint.
  await ac.set('climate', 'thermostat', { occupiedCoolingSetpoint: 2200 });
  await waitFor(() => ac.resources()['/temperature/desired/0'].temperature === 22);
  await waitFor(() => ac.state('climate', 'thermostat').occupiedHeatingSetpoint === 2200, 4000);
  // Auto, Dry and Fan are modes of their own over Matter.
  for (const [mode, code] of [[1, 'Auto'], [8, 'Dry'], [7, 'Wind']]) {
    await ac.set('climate', 'thermostat', { systemMode: mode });
    await waitFor(() => ac.resources()['/mode/vs/0'][`${V}modes`][0] === code);
    await waitFor(() => ac.state('climate', 'thermostat').systemMode === mode);
  }
  // A change at the unit (its own remote) shows over Matter.
  await ac.platform.helper.request('sim', { key: AC, action: 'remote', path: ['temperature', 'desired', '0'], body: { temperature: 25 } });
  await waitFor(() => ac.state('climate', 'thermostat').occupiedCoolingSetpoint === 2500);
  // Off.
  await ac.set('climate', 'thermostat', { systemMode: 0 });
  await waitFor(() => ac.resources()['/power/vs/0'][`${V}power`] === 'Off');
  // It stays off: showing "off" over Matter (the fan at nothing) is never taken for a command.
  const writes = async () => (await ac.platform.helper.request('sim', { key: AC, action: 'writes' })).writes;
  const sentBefore = await writes();
  await new Promise((r) => { setTimeout(r, 500); });
  assert.equal(ac.resources()['/power/vs/0'][`${V}power`], 'Off');
  // And a change made at the unit itself is shown, with nothing sent back to it.
  await ac.platform.helper.request('sim', { key: AC, action: 'remote', path: ['power', 'vs', '0'], body: { [`${V}power`]: 'On' } });
  await waitFor(() => ac.state('climate', 'thermostat').systemMode !== 0);
  await ac.platform.helper.request('sim', { key: AC, action: 'remote', path: ['wind', 'strength', 'vs', '0'], body: { [`${V}modes`]: '2' } });
  await waitFor(() => ac.state('climate', 'fanControl').percentCurrent === 50, 4000);
  await new Promise((r) => { setTimeout(r, 400); });
  assert.equal(await writes(), sentBefore, 'nothing was sent to the unit');
  assert.deepEqual(matterWarnings(), []);
});

test('an air conditioner over Matter: fan speed and Auto, swing, its switches, its light, sensors and power', async (t) => {
  if (skipped(t)) { return; }
  const ac = await open('ac_windfree', { via: 'both' });
  t.after(() => ac.platform.stop());
  await waitFor(() => ac.state('climate', 'fanControl') !== undefined);
  assert.equal(ac.state('climate', 'fanControl').fanMode, 0, 'off with the unit');
  await ac.set('climate', 'thermostat', { systemMode: 3 });
  await waitFor(() => ac.state('climate', 'fanControl').fanMode === 5, 4000);
  assert.equal(ac.state('climate', 'fanControl').fanModeSequence, 2);
  // Switching on is still being shown (the unit's own readings follow it): a write made while the
  // same values are being written from here is taken for that write, so the test lets it settle.
  await new Promise((r) => { setTimeout(r, 300); });
  // A speed: the highest of the unit's manual speeds.
  await ac.set('climate', 'fanControl', { percentSetting: 100 });
  await waitFor(() => ac.resources()['/wind/strength/vs/0'][`${V}modes`] === '4');
  await waitFor(() => ac.state('climate', 'fanControl').percentCurrent === 100);
  // Auto again, by its mode; and "off" on the fan never switches the unit off.
  await ac.set('climate', 'fanControl', { fanMode: 5 });
  await waitFor(() => ac.resources()['/wind/strength/vs/0'][`${V}modes`] === '0');
  await ac.set('climate', 'fanControl', { fanMode: 0 }).catch(() => {});
  await new Promise((r) => { setTimeout(r, 150); });
  assert.equal(ac.resources()['/power/vs/0'][`${V}power`], 'On');
  // Swing up and down, as a switch.
  await ac.command('swing', 'onOff', 'on');
  await waitFor(() => /vertical|Up/i.test(JSON.stringify(ac.resources()['/wind/direction/vs/0'] ?? {})) || ac.device.handler.model.state.swing === 'vertical');
  await waitFor(() => ac.state('swing', 'onOff').onOff === true);
  // What HomeKit has as switches, a light and sensors is over Matter by the same names.
  const C = ac.api.hap.Characteristic;
  const parts = ac.device.accessory.services.filter((s) => s.subtype).map((s) => s.subtype);
  for (const part of ['sl-light', 'sl-humidity']) {
    assert.ok(parts.includes(part), part);
    assert.ok(ac.at(part).uuid, `${part} over Matter`);
  }
  assert.equal(ac.state('sl-humidity', 'relativeHumidityMeasurement').measuredValue, 4200);
  await ac.command('sl-light', 'onOff', 'off');
  await waitFor(() => ac.device.handler.services.get('light').getCharacteristic(C.On).value === false);
  // Power and energy, in Matter's units, beside the other parts.
  assert.equal(ac.state('power', 'electricalEnergyMeasurement').cumulativeEnergyImported.energy, 320_470_000);
  assert.equal(typeof ac.state('power', 'electricalPowerMeasurement').activePower, 'number');
  // The filter's life has no place over Matter.
  assert.equal(ac.at('sl-filter').uuid, undefined);
});

test('Matter alone: the appliance leaves HomeKit, works over Matter, and Homebridge is never told about it again', async (t) => {
  if (skipped(t)) { return; }
  const first = await open('ac_windfree');
  const kept = first.api.registered.map((r) => r.accessory);
  await first.platform.stop();
  assert.equal(kept.length, 1);
  // The same bridge, now with this appliance on Matter alone.
  const updates = [];
  const alone = await open('ac_windfree', { via: 'matter', cached: kept, storage: first.storage });
  t.after(() => alone.platform.stop());
  alone.api.updatePlatformAccessories = (list) => updates.push(...list);
  assert.deepEqual(alone.api.unregistered.map((a) => a.UUID), [kept[0].UUID], 'taken out of HomeKit');
  assert.equal(alone.api.registered.length, 0);
  await waitFor(() => alone.state('climate', 'thermostat') !== undefined);
  // It still works, over Matter.
  await alone.set('climate', 'thermostat', { systemMode: 3 });
  await waitFor(() => alone.resources()['/power/vs/0'][`${V}power`] === 'On');
  await new Promise((r) => { setTimeout(r, 200); });
  assert.deepEqual(updates, [], 'Homebridge is never told about it again, or it would be back in HomeKit at the next start');
});

test('the choice changes while the bridge runs: into HomeKit and off Matter, and the other way, without a restart', async (t) => {
  if (skipped(t)) { return; }
  const fs = await import('node:fs');
  const storage = tmpDir();
  const file = path.join(storage, 'config.json');
  const save = (extra) => fs.writeFileSync(file, JSON.stringify({ platforms: [{ platform: PLATFORM_NAME, devices: [{ host: '10.0.0.5', id: AC, name: 'Unit', ...extra }] }] }));
  save({});
  const api = makeApi(storage);
  Object.defineProperty(api, 'matter', { value: real.matter, configurable: true });
  api.isMatterEnabled = () => true;
  const old = SamsungLocalPlatform.configWatchMs;
  SamsungLocalPlatform.configWatchMs = 40;
  t.after(() => { SamsungLocalPlatform.configWatchMs = old; });
  const platform = new SamsungLocalPlatform(quietLog, { platform: PLATFORM_NAME, devices: [{ host: '10.0.0.5', id: AC, name: 'Unit' }] }, api,
    { createHelper: helper([{ host: '10.0.0.5', fixture: fixturePath('ac_windfree') }]), startGapMs: 0, startSettleMs: 0, matterSweepMs: 20, configPath: file });
  t.after(() => platform.stop());
  await platform.start();
  await waitFor(() => platform.devices.get(AC)?.link.online && platform.devices.get(AC).link.resources);
  assert.equal(api.registered.length, 1);
  assert.equal(real.server.getAccessories().length, 0);
  // Matter alone.
  await new Promise((r) => { setTimeout(r, 60); });
  save({ via: 'matter' });
  // The air conditioner and each of its switches: all its accessories, and nothing else.
  const held = () => [...new Set([...(platform.matterSide.shown.get(AC)?.places.values() ?? [])].map((p) => p.uuid))];
  await waitFor(() => api.unregistered.length === 1 && held().length > 0 && real.server.getAccessories().length === held().length, 6000);
  assert.ok(quietLog.lines.some(([, m]) => /now shown through Matter alone \(was HomeKit\)/.test(m)));
  // Each part an accessory of its own.
  save({ via: 'matter', matterGroup: false });
  await waitFor(() => real.server.getAccessories().length === held().length && held().length > 3, 6000);
  // Back to HomeKit: registered again, and nothing is left over Matter.
  save({});
  await waitFor(() => api.registered.length === 2 && real.server.getAccessories().length === 0, 6000);
});

test('a washer over Matter: the cycle as a switch, its sensors, and each group of switches as one accessory', async (t) => {
  if (skipped(t)) { return; }
  quietLog.lines.length = 0;
  const W = idOf('washer_topload');
  const plain = await open('washer_topload', { withMatter: false, extra: { features: { ctlSpin: true } } });
  t.after(() => plain.platform.stop());
  const washer = await open('washer_topload', { via: 'both', extra: { features: { ctlSpin: true } } });
  t.after(() => washer.platform.stop());
  assert.deepEqual(shape(washer.api), shape(plain.api), 'HomeKit holds exactly what it holds without Matter');
  await waitFor(() => washer.at('cycle').uuid);
  assert.equal(typeof washer.state('cycle', 'onOff').onOff, 'boolean');
  // The finished sensor is a sensor over Matter too.
  const S = washer.api.hap.Service;
  const sensors = washer.device.accessory.services.filter((s) => s.UUID === S.OccupancySensor.UUID);
  assert.ok(sensors.length > 0);
  assert.ok(washer.at(sensors[0].subtype).uuid);
  // A group of switches is an accessory of its own in HomeKit, and one over Matter holding them.
  const groups = washer.api.registered.map((r) => r.accessory).filter((a) => a.context.groupOf === W);
  assert.ok(groups.length >= 1, 'the spin levels are a group');
  const key = `${W}:${groups[0].UUID}`;
  const first = groups[0].services.find((s) => s.subtype);
  await waitFor(() => washer.at(first.subtype, key).uuid);
  assert.ok(washer.at(first.subtype, key).partId, 'held in one accessory');
  assert.notEqual(washer.at(first.subtype, key).uuid, washer.at('cycle').uuid);
  // Child lock and time left have no place over Matter.
  assert.equal(washer.at('kidsLock').uuid, undefined);
  assert.deepEqual(matterWarnings(), []);
});

test('a robot vacuum is a vacuum over Matter; a purifier, a refrigerator, an oven and a dehumidifier are taken as built', async (t) => {
  if (skipped(t)) { return; }
  quietLog.lines.length = 0;
  const robot = await open('vacuum_jetbot', { via: 'both' });
  await waitFor(() => robot.at('clean').uuid);
  assert.equal(robot.state('clean', 'rvcRunMode').currentMode, 0);
  assert.equal(robot.state('clean', 'rvcOperationalState').operationalState, 0x42);
  await robot.platform.stop();
  for (const name of ['purifier_tower', 'refrigerator_french', 'oven_wall', 'dehumidifier']) {
    const one = await open(name, { via: 'both' });
    await waitFor(() => one.platform.matterSide.shown.size > 0);
    await new Promise((r) => { setTimeout(r, 150); });
    assert.ok(real.server.getAccessories().length > 0, name);
    await one.platform.stop();
    await real.server.unregisterPlatformAccessories('x', 'y', real.server.getAccessories());
  }
  assert.deepEqual(matterWarnings(), []);
});

test('a TV over Matter: its switches as in HomeKit, and a player with a speaker for the systems that have one', async (t) => {
  if (skipped(t)) { return; }
  quietLog.lines.length = 0;
  const tv = await fakeTv();
  const api = makeApi(tmpDir());
  Object.defineProperty(api, 'matter', { value: real.matter, configurable: true });
  api.isMatterEnabled = () => true;
  const id = 'tv-tv-test-1';
  const platform = new SamsungLocalPlatform(quietLog,
    { platform: PLATFORM_NAME, via: 'both', devices: [{ host: '127.0.0.1', id, type: 'tv', tvMode: 'tile', name: 'Majlis TV', tvSwitches: ['power', 'mute'] }] }, api,
    { tv: { ports: { ...tv.ports, screenPort: 1 }, pollMs: 60 }, appleRemote: { advertise: false }, matterSweepMs: 20, createHelper: () => { throw new Error('no helper'); } });
  t.after(() => { platform.stop(); tv.close(); });
  await platform.start();
  assert.equal(api.external.length, 1, 'the TV tile is HomeKit\'s own, as before');
  assert.equal(api.registered.length, 1, 'and its switches are in the bridge, as before');
  const at = (key, part) => platform.matterSide.where(key, part) ?? {};
  await waitFor(() => at(id, 'power').uuid && at(`${id}:player`, 'player').uuid);
  const state = (key, part, cluster) => real.server.getAccessoryState(at(key, part).uuid, cluster, at(key, part).partId);
  await waitFor(() => state(id, 'power', 'onOff')?.onOff === true);
  await waitFor(() => state(`${id}:player`, 'player', 'onOff')?.onOff === true);
  // A key from the other system's remote, and play.
  await real.server.triggerCommand(at(`${id}:player`, 'player').uuid, 'keypadInput', 'sendKey', { keyCode: 1 }, 'player');
  await real.server.triggerCommand(at(`${id}:player`, 'player').uuid, 'mediaPlayback', 'play', {}, 'player');
  await waitFor(() => tv.keys.includes('KEY_UP') && tv.keys.includes('KEY_PLAY'));
  // Mute, on the speaker.
  await real.server.triggerCommand(at(`${id}:player`, 'speaker').uuid, 'onOff', 'off', {}, 'speaker');
  await waitFor(() => tv.keys.includes('KEY_MUTE'));
  await waitFor(() => state(id, 'mute', 'onOff')?.onOff === true, 4000);
  assert.deepEqual(matterWarnings(), []);
});

test('an appliance that drops off is not reachable over Matter, and is again when it returns', async (t) => {
  if (skipped(t)) { return; }
  const ac = await open('ac_windfree', { via: 'both' });
  t.after(() => ac.platform.stop());
  await waitFor(() => ac.at('climate').uuid);
  const reach = () => real.server.getAccessoryState(ac.at('climate').uuid, 'bridgedDeviceBasicInformation')?.reachable;
  await waitFor(() => reach() === true);
  await ac.platform.helper.request('sim', { key: AC, action: 'offline' });
  await waitFor(() => reach() === false, 30_000);
  await assert.rejects(() => ac.command('swing', 'onOff', 'on'));
  await ac.platform.helper.request('sim', { key: AC, action: 'online' });
  await waitFor(() => reach() === true, 30_000);
});

/** What a restart leaves: Homebridge hands the kept Matter accessories back, and its server starts empty. */
async function restart(first) {
  // Every accessory of what it shows is held first, so none of them lands after the count below.
  const shownUuids = () => [...(first.platform.matterSide?.shown.values() ?? [])].flatMap((s) => [...s.places.values()].map((p) => p.uuid));
  await waitFor(() => shownUuids().every((u) => held().includes(u)), 4000).catch(() => {});
  await first.platform.stop();
  const kept = [...real.server.getAccessories()];
  await real.server.unregisterPlatformAccessories('x', 'y', kept);
  return kept;
}
const held = () => real.server.getAccessories().map((a) => a.UUID ?? a.uuid).sort();

test('after a restart with the appliance away, it is over Matter at once as it was, and is not swept', async (t) => {
  if (skipped(t)) { return; }
  const first = await open('ac_windfree', { via: 'both' });
  await waitFor(() => first.at('climate').uuid);
  // Every accessory of the unit held, before it is counted.
  const all = () => [...new Set([...first.platform.matterSide.shown.get(AC).places.values()].map((p) => p.uuid))];
  await waitFor(() => first.at('swing').uuid && all().every((u) => held().includes(u)));
  const before = held();
  assert.ok(before.includes(first.at('climate').uuid));
  const cached = first.api.registered.map((r) => r.accessory);
  const kept = await restart(first);
  const second = await open('ac_windfree', { via: 'both', cached, keptMatter: kept, storage: first.storage, reachable: false });
  t.after(() => second.platform.stop());
  await waitFor(() => held().length === before.length, 2000);
  await new Promise((r) => { setTimeout(r, 300); }); // well past the sweep
  assert.deepEqual(held(), before, 'the same accessory: its room and automations in the other app are kept');
  assert.equal(second.state('climate', 'thermostat').occupiedCoolingSetpoint, 2600, 'as it was last known');
  await waitFor(() => real.server.getAccessoryState(second.at('climate').uuid, 'bridgedDeviceBasicInformation')?.reachable === false);
});

test('Matter alone after a restart with the appliance away: built from its last reading, the same accessory, HomeKit untouched', async (t) => {
  if (skipped(t)) { return; }
  const first = await open('washer_topload', { via: 'matter' });
  await waitFor(() => first.at('cycle').uuid);
  const before = held();
  const kept = await restart(first);
  const second = await open('washer_topload', { via: 'matter', keptMatter: kept, storage: first.storage, reachable: false });
  t.after(() => second.platform.stop());
  await waitFor(() => held().length === before.length, 2000);
  await new Promise((r) => { setTimeout(r, 300); });
  assert.deepEqual(held(), before);
  assert.equal(second.api.registered.length, 0);
  assert.equal(second.api.unregistered.length, 0);
});

test('an appliance taken out of the settings is taken off Matter at the next start', async (t) => {
  if (skipped(t)) { return; }
  const first = await open('ac_windfree', { via: 'both' });
  await waitFor(() => first.at('climate').uuid);
  const kept = await restart(first);
  const removed = [];
  const api = makeApi(first.storage);
  Object.defineProperty(api, 'matter', { value: { ...real.matter, unregisterPlatformAccessories: async (p, q, list) => { removed.push(...list.map((a) => a.UUID)); } }, configurable: true });
  api.isMatterEnabled = () => true;
  const platform = new SamsungLocalPlatform(quietLog, { platform: PLATFORM_NAME, devices: [] }, api, { matterSweepMs: 20 });
  t.after(() => platform.stop());
  kept.forEach((a) => platform.configureMatterAccessory(a));
  await platform.start();
  await waitFor(() => removed.length === kept.length, 2000);
});

test('a state the Matter server does not take is written again, not counted as sent', async (t) => {
  if (skipped(t)) { return; }
  const ac = await open('ac_windfree', { via: 'both' });
  t.after(() => ac.platform.stop());
  await waitFor(() => ac.state('climate', 'thermostat')?.occupiedCoolingSetpoint === 2600);
  // The next write of the thermostat fails once, as in a passing fault.
  const side = ac.platform.matterSide;
  const update = side.matter.updateAccessoryState;
  let failed = 0;
  side.matter = { ...side.matter, updateAccessoryState: async (uuid, cluster, ...rest) => { if (cluster === 'thermostat' && !failed) { failed += 1; throw new Error('busy'); } return update(uuid, cluster, ...rest); } };
  await ac.platform.helper.request('sim', { key: AC, action: 'remote', path: ['temperature', 'desired', '0'], body: { temperature: 23 } });
  await waitFor(() => ac.state('climate', 'thermostat').occupiedCoolingSetpoint === 2300, 4000);
  assert.equal(failed, 1, 'the first write failed, and the same reading was written again');
});

test('a command from Matter that lands while the state is being written is carried out, not dropped', async (t) => {
  if (skipped(t)) { return; }
  const ac = await open('ac_windfree', { via: 'both' });
  t.after(() => ac.platform.stop());
  await waitFor(() => ac.state('climate', 'thermostat')?.occupiedCoolingSetpoint === 2600);
  // The next write of the thermostat takes its time, and the Home app sends Cool in the middle of it.
  const side = ac.platform.matterSide;
  const update = side.matter.updateAccessoryState;
  let slow = true;
  let inside = null;
  side.matter = { ...side.matter, updateAccessoryState: async (uuid, cluster, ...rest) => {
    if (cluster === 'thermostat' && slow) {
      slow = false;
      inside = Promise.resolve().then(() => ac.set('climate', 'thermostat', { systemMode: 3 }));
      await inside.catch(() => {}); // the write itself goes on once the command has come in
    }
    return update(uuid, cluster, ...rest);
  } };
  await ac.platform.helper.request('sim', { key: AC, action: 'remote', path: ['temperature', 'desired', '0'], body: { temperature: 24 } });
  await waitFor(() => inside !== null);
  await inside;
  await waitFor(() => ac.resources()['/power/vs/0'][`${V}power`] === 'On');
  await waitFor(() => ac.resources()['/mode/vs/0'][`${V}modes`][0] === 'Cool');
  await waitFor(() => ac.state('climate', 'thermostat').systemMode === 3 && ac.state('climate', 'thermostat').occupiedCoolingSetpoint === 2400);
});

test('"Refresh the Home app" reaches Matter too: each accessory is told to be read again, with its identity kept', async (t) => {
  if (skipped(t)) { return; }
  const ac = await open('ac_windfree', { via: 'both' });
  t.after(() => ac.platform.stop());
  await waitFor(() => ac.at('climate').uuid && held().includes(ac.at('climate').uuid));
  const uuid = ac.at('climate').uuid;
  const version = () => Number(real.server.getAccessoryState(uuid, 'bridgedDeviceBasicInformation')?.configurationVersion ?? 0);
  const before = version();
  const took = await ac.platform.matterSide.refresh();
  assert.ok(took >= 1, 'the accessory took it');
  assert.ok(version() > before, 'its configuration version went up');
  assert.equal(ac.at('climate').uuid, uuid, 'the same accessory');
  assert.ok(held().includes(uuid));
});

test('Matter on for the bridge with nothing shown through it: said at the start, counted for the day, quiet otherwise', async () => {
  const said = (lines) => lines.filter((l) => /runs for nothing/.test(l)).length;
  const capture = () => { const lines = []; const put = (m) => lines.push(String(m)); return { lines, log: { info: put, warn: put, error: put, debug: () => {}, success: put } }; };
  const idle = capture();
  const a = await open('ac_windfree', { log: idle.log });
  try {
    assert.equal(said(idle.lines), 1, 'said once');
    assert.deepEqual(a.platform.drops.snapshot().days.at(-1).bridge, { starts: 1, matterStarts: 1, matter: true, shown: 0 });
    assert.equal(readJson(a.platform.paths.running).matterShown, 0);
  } finally { await a.platform.stop?.(); }
  const used = capture();
  const b = await open('ac_windfree', { via: 'both', log: used.log });
  try {
    assert.equal(said(used.lines), 0, 'an appliance is shown through Matter');
    assert.deepEqual(b.platform.drops.snapshot().days.at(-1).bridge, { starts: 1, matterStarts: 1, matter: true, shown: 1 });
  } finally { await b.platform.stop?.(); }
  const off = capture();
  const c = await open('ac_windfree', { withMatter: false, log: off.log });
  try {
    assert.equal(said(off.lines), 0, 'Matter is off for the bridge');
    assert.deepEqual(c.platform.drops.snapshot().days.at(-1).bridge, { starts: 1, matterStarts: 0, matter: false, shown: 0 });
  } finally { await c.platform.stop?.(); }
});

/** What the air conditioner is doing over Matter (cooling, heating, fan), as Apple Home reads it. */
const running = (ac) => {
  const r = ac.state('climate', 'thermostat').thermostatRunningState ?? {};
  return { cool: Boolean(r.cool), heat: Boolean(r.heat), fan: Boolean(r.fan) };
};

test('an air conditioner over Matter is one accessory, as in Sensibo: a room air conditioner first, with its fan, and its switches inside by name', async (t) => {
  if (skipped(t)) { return; }
  quietLog.lines.length = 0;
  const ac = await open('ac_windfree', { via: 'both', extra: { features: { sleep: true } } });
  t.after(() => ac.platform.stop());
  const inside = ['sl-windFree', 'sl-fast', 'sl-quiet', 'sl-sleep', 'sl-light', 'sl-humidity', 'swing', 'power'];
  await waitFor(() => ac.at('climate').uuid && held().includes(ac.at('climate').uuid));
  const main = real.server.getAccessories().find((a) => (a.UUID ?? a.uuid) === ac.at('climate').uuid);
  assert.equal(main.deviceType.name, real.matter.deviceTypes.BridgedNode.name);
  assert.equal(main.displayName, 'Unit');
  assert.equal(main.parts[0].id, 'climate', 'the air conditioner is the first part, so Apple Home draws the accessory by it');
  assert.equal(main.parts[0].deviceType.name, real.matter.deviceTypes.RoomAirConditioner.name, 'first part: a room air conditioner');
  assert.ok(!main.parts.some((p) => p.id === 'fan'), 'its fan is inside the air conditioner, not a part of its own');
  // Every switch, the light, the swing and the readings: parts of that one accessory, named as in HomeKit.
  const C = ac.api.hap.Characteristic;
  const names = new Map(ac.device.accessory.services.filter((s) => s.subtype).map((s) => [s.subtype, s.getCharacteristic(C.ConfiguredName).value]));
  for (const part of inside) {
    assert.equal(ac.at(part).uuid, main.UUID ?? main.uuid, `${part} is inside the air conditioner`);
    assert.ok(ac.at(part).partId, `${part} is a part`);
    if (names.has(part)) {
      assert.equal(main.parts.find((p) => p.id === ac.at(part).partId).displayName, names.get(part));
    }
  }
  assert.equal(held().filter((u) => u === (main.UUID ?? main.uuid)).length, 1);
  assert.equal(real.server.getAccessories().length, 1, 'one accessory for the unit');
  // Its temperature, on and off, and its fan speed are on the first part.
  assert.equal(ac.state('climate', 'thermostat').occupiedCoolingSetpoint, 2600);
  assert.equal(ac.state('climate', 'onOff').onOff, false);
  assert.equal(ac.state('climate', 'fanControl').fanModeSequence, 2);
  assert.deepEqual(running(ac), { cool: false, heat: false, fan: false }, 'off: plain, nothing running');
  await ac.command('climate', 'onOff', 'on');
  await waitFor(() => ac.resources()['/power/vs/0'][`${V}power`] === 'On');
  await waitFor(() => ac.state('climate', 'onOff').onOff === true);
  // On in Cool: cooling, as the HomeKit tile shows it, so Apple Home draws the tile blue.
  await waitFor(() => running(ac).cool === true);
  assert.equal(running(ac).heat, false);
  if (ac.state('climate', 'thermostat').thermostatRunningMode !== undefined) {
    assert.equal(ac.state('climate', 'thermostat').thermostatRunningMode, 3);
  }
  await ac.command('climate', 'onOff', 'off');
  await waitFor(() => running(ac).cool === false);
  await waitFor(() => ac.resources()['/power/vs/0'][`${V}power`] === 'Off');
  // A switch inside still goes the way its tile does.
  await ac.command('sl-windFree', 'onOff', 'on');
  await waitFor(() => ac.device.handler.services.get('windFree').getCharacteristic(C.On).value === true);
  assert.deepEqual(matterWarnings(), []);
});

test('an air conditioner of another shape left by an earlier version is a new accessory, and the old one is taken off', async (t) => {
  if (skipped(t)) { return; }
  // What 2.0.16 left: the climate alone, under the identity of the earlier accessory. A controller
  // keeps a broken record of an identity met with other parts, so it is not used again.
  const before = { UUID: makeApi().hap.uuid.generate(`${UUID_NAMESPACE}${AC}:matter:whole:climate=x,fan=x,swing=x,sl-windFree=x`),
    displayName: 'Unit', deviceType: real.matter.deviceTypes.BridgedNode, context: { key: AC, whole: true }, parts: [] };
  const ac = await open('ac_windfree', { via: 'both', keptMatter: [before] });
  t.after(() => ac.platform.stop());
  await waitFor(() => ac.at('climate').uuid && held().includes(ac.at('climate').uuid));
  assert.notEqual(ac.at('climate').uuid, before.UUID, 'another shape: another accessory');
  assert.equal(ac.at('sl-windFree').uuid, ac.at('climate').uuid, 'its switches inside it');
  await waitFor(() => !held().includes(before.UUID), 2000);
});

/** A copy of a fixture whose unit takes the given temperature step. */
function stepFixture(name, increment) {
  const data = JSON.parse(fs.readFileSync(fixturePath(name), 'utf8'));
  const text = JSON.stringify(data).replace(/"x\.com\.samsung\.da\.increment":"[^"]*"/g, `"x.com.samsung.da.increment":"${increment}"`);
  const file = path.join(tmpDir(), `${name}-${increment}.json`);
  fs.writeFileSync(file, text);
  return file;
}

test('the temperature from Matter goes on the step of the HomeKit dial in the direction it moved, one press one step, and the dial shows what the unit took', async (t) => {
  if (skipped(t)) { return; }
  quietLog.lines.length = 0;
  const desired = (ac) => ac.resources()['/temperature/desired/0']?.temperature;
  // Read only once the part is there: a slow runner asked before it was (2.0.30's publish run).
  const cooling = (ac) => ac.state('climate', 'thermostat')?.occupiedCoolingSetpoint;
  const heating = (ac) => ac.state('climate', 'thermostat')?.occupiedHeatingSetpoint;

  // A unit of whole degrees: the half degree the Home app sends goes to the whole one in the
  // direction it moved, so each press is one degree, down as well as up.
  const whole = await open('ac_windfree', { via: 'both' });
  t.after(() => whole.platform.stop());
  await waitFor(() => cooling(whole) === 2600);
  await whole.set('climate', 'thermostat', { occupiedCoolingSetpoint: 2250 });
  await waitFor(() => desired(whole) === 22);
  await waitFor(() => cooling(whole) === 2200 && heating(whole) === 2200, 10_000);
  // One press down (half a degree in the Home app): one degree down, not back to where it was.
  await whole.set('climate', 'thermostat', { occupiedCoolingSetpoint: 2150 });
  await waitFor(() => desired(whole) === 21);
  await waitFor(() => cooling(whole) === 2100 && heating(whole) === 2100, 10_000);
  // One press up straight after the dial shows it: one degree up.
  await whole.set('climate', 'thermostat', { occupiedCoolingSetpoint: 2150 });
  await waitFor(() => desired(whole) === 22);
  await waitFor(() => cooling(whole) === 2200 && heating(whole) === 2200, 10_000);
  await restart(whole);

  // A unit that takes half degrees, with half a degree chosen: the half degree is sent as it is.
  const half = await open('ac_windfree', { via: 'both', file: stepFixture('ac_windfree', '0.5'), extra: { tempStep: 0.5 } });
  t.after(() => half.platform.stop());
  assert.equal(half.device.handler.homeStep, 0.5);
  await waitFor(() => cooling(half) === 2600);
  await half.set('climate', 'thermostat', { occupiedCoolingSetpoint: 2250 });
  await waitFor(() => desired(half) === 22.5);
  await waitFor(() => cooling(half) === 2250 && heating(half) === 2250, 10_000);
  // A step finer than the unit's is put on the unit's, in the direction it moved.
  await half.set('climate', 'thermostat', { occupiedCoolingSetpoint: 2420 });
  await waitFor(() => desired(half) === 24.5);
  await waitFor(() => cooling(half) === 2450, 10_000);
  await restart(half);

  // The same unit with nothing chosen: the whole degree, the standard, as the HomeKit dial.
  const chosen = await open('ac_windfree', { via: 'both', file: stepFixture('ac_windfree', '0.5') });
  t.after(() => chosen.platform.stop());
  assert.equal(chosen.device.handler.homeStep, 1);
  await waitFor(() => cooling(chosen) === 2600);
  await chosen.set('climate', 'thermostat', { occupiedCoolingSetpoint: 2150 });
  await waitFor(() => desired(chosen) === 21);
  await waitFor(() => cooling(chosen) === 2100 && heating(chosen) === 2100, 10_000);
  assert.deepEqual(matterWarnings(), []);
});
