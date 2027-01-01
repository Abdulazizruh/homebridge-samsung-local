import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { SamsungLocalPlatform } from '../src/platform.js';
import { PLATFORM_NAME } from '../src/settings.js';
import { pluginPaths } from '../src/storage.js';
import { SoundbarClient, isSoundbar } from '../src/soundbar/client.js';
import { makeApi, quietLog } from './support.js';
import { fakeSoundbar } from './sim/soundbar.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sbt-'));
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const waitFor = async (fn, ms = 4000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) { throw new Error('timed out'); }
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('soundbar IP control: one token, kept and sent with every call, asked for again once when another program took it (issue #11)', async (t) => {
  const bar = await fakeSoundbar();
  t.after(() => bar.close());
  const saved = [];
  const client = new SoundbarClient({ host: '127.0.0.1', port: bar.port, saveToken: (x) => saved.push(x), retryMs: 0 });
  assert.equal(await client.power(), true);
  assert.equal(bar.issued, 1);
  assert.deepEqual(saved, ['token-1']);
  assert.equal(await client.volume(), 12);
  assert.equal(bar.issued, 1, 'the token is kept');
  assert.equal(bar.noAccept, 0, 'every request says it takes JSON');
  bar.steal();
  await client.setInput('HDMI_IN1');
  assert.equal(bar.inputSource, 'HDMI_IN1');
  assert.equal(bar.issued, 2, 'asked for again once');
  // Commands go one at a time and all arrive.
  await Promise.all([client.setVolume(20), client.setMute(true), client.setPower(false)]);
  assert.deepEqual([bar.volume, bar.mute, bar.power], [20, true, 'powerOff']);
});

test('soundbar IP control: a model without the level or mute call is stepped and toggled; a closed port says to switch IP control on', async (t) => {
  const bar = await fakeSoundbar({ volumeControl: false, muteControl: false });
  t.after(() => bar.close());
  const client = new SoundbarClient({ host: '127.0.0.1', port: bar.port, retryMs: 0 });
  await client.setVolume(15);
  assert.equal(bar.volume, 15);
  await client.setVolume(90);
  assert.equal(bar.volume, 15 + 25, 'at most 25 steps for one change');
  await client.setMute(true);
  assert.equal(bar.mute, true);
  await client.setMute(true);
  assert.equal(bar.mute, true, 'not toggled when already muted');

  const closed = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
  const none = new SoundbarClient({ host: '127.0.0.1', port: closed, timeoutMs: 1000 });
  await assert.rejects(none.power(), /IP control is not on/);
});

test('a soundbar is told apart from a TV on the info page', () => {
  assert.equal(isSoundbar({ model: 'HW-QS750F' }), true);
  assert.equal(isSoundbar({ model: 'QE55Q80B', type: 'Samsung SmartTV' }), false);
  assert.equal(isSoundbar({ model: '', type: 'Samsung Soundbar' }), true);
});

test('soundbar in Apple Home: a power switch, the volume as a light, a switch per input asked for; nothing needs the Python helper', async (t) => {
  const bar = await fakeSoundbar();
  const storage = tmpDir();
  const api = makeApi(storage);
  const platform = new SamsungLocalPlatform(quietLog,
    { platform: PLATFORM_NAME, devices: [{ host: '127.0.0.1', id: 'sb-test-1', type: 'soundbar', name: 'Majlis Soundbar', model: 'HW-QS750F', soundbarInputs: ['E_ARC', 'HDMI_IN1', 'NOT_A_SOURCE'] }] }, api,
    { soundbarClient: { port: bar.port, retryMs: 0 }, soundbar: { pollMs: 50, offPollMs: 50 }, createHelper: () => { throw new Error('a soundbar must not need the Python helper'); } });
  await platform.start();
  t.after(async () => { await platform.stop(); await bar.close(); });
  assert.equal(api.registered.length, 1);
  const handler = platform.soundbars[0];
  const C = api.hap.Characteristic;
  const S = api.hap.Service;
  const acc = handler.accessory;
  assert.equal(acc.services.filter((s) => s.UUID === S.Switch.UUID).length, 1 + 2, 'power and two real inputs');
  assert.equal(handler.services.get('input:E_ARC').getCharacteristic(C.ConfiguredName).value, 'Majlis Soundbar TV (eARC)');
  await waitFor(() => handler.online && handler.services.get('volume').getCharacteristic(C.Brightness).value === 12);
  assert.equal(handler.services.get('power').getCharacteristic(C.On).value, true);
  assert.equal(handler.services.get('input:E_ARC').getCharacteristic(C.On).value, true);
  assert.equal(readJson(pluginPaths(storage).soundbarTokens)['sb-test-1'], 'token-1');

  await handler.services.get('volume').getCharacteristic(C.Brightness).handleSetRequest(30);
  assert.equal(bar.volume, 30);
  await handler.services.get('volume').getCharacteristic(C.On).handleSetRequest(false);
  assert.equal(bar.mute, true, 'the light off is muted');
  await handler.services.get('input:HDMI_IN1').getCharacteristic(C.On).handleSetRequest(true);
  assert.equal(bar.inputSource, 'HDMI_IN1');
  assert.equal(handler.services.get('input:E_ARC').getCharacteristic(C.On).value, false, 'one input at a time');
  await handler.services.get('power').getCharacteristic(C.On).handleSetRequest(false);
  assert.equal(bar.power, 'powerOff');
  await waitFor(() => handler.services.get('volume').getCharacteristic(C.On).value === false);

  // Out of reach: after three readings it shows as not responding, and comes back by itself.
  await bar.close();
  await waitFor(() => handler.online === false, 8000);
});

test('soundbar without the volume option: no light, and the token is kept for the next start', async (t) => {
  const bar = await fakeSoundbar();
  t.after(() => bar.close());
  const storage = tmpDir();
  const config = { platform: PLATFORM_NAME, devices: [{ host: '127.0.0.1', id: 'sb-test-2', type: 'soundbar', name: 'Bar', soundbarVolume: false }] };
  const overrides = { soundbarClient: { port: bar.port, retryMs: 0 }, soundbar: { pollMs: 50, offPollMs: 50 } };
  const api = makeApi(storage);
  const platform = new SamsungLocalPlatform(quietLog, config, api, overrides);
  await platform.start();
  const handler = platform.soundbars[0];
  assert.equal(handler.accessory.services.some((s) => s.UUID === api.hap.Service.Lightbulb.UUID), false);
  await waitFor(() => handler.online);
  await platform.stop();
  // The next start uses the kept token: no new one is asked for.
  const again = new SamsungLocalPlatform(quietLog, config, makeApi(storage), overrides);
  await again.start();
  await waitFor(() => again.soundbars[0].online);
  await again.stop();
  assert.equal(bar.issued, 1);
});

test('soundbar over Matter: shown with its own switches and light when Matter is chosen, and taken off when only HomeKit is', async (t) => {
  const bar = await fakeSoundbar();
  t.after(() => bar.close());
  for (const via of ['both', 'homekit']) {
    const shown = [];
    const touched = [];
    const api = makeApi(tmpDir());
    const platform = new SamsungLocalPlatform(quietLog,
      { platform: PLATFORM_NAME, via, devices: [{ host: '127.0.0.1', id: 'sb-test-3', type: 'soundbar', name: 'Majlis Soundbar', model: 'HW-QS750F', soundbarInputs: ['E_ARC'] }] }, api,
      { soundbarClient: { port: bar.port, retryMs: 0 }, soundbar: { pollMs: 50, offPollMs: 50 }, matterSweepMs: 10 });
    platform.matterSide = {
      show: async (key, what) => { shown.push([key, what]); },
      touch: (key) => touched.push(key),
      sweep: async () => {},
      reachable: () => {},
      configure: () => {},
      refresh: async () => {},
      stop: async () => {},
    };
    await platform.start();
    const handler = platform.soundbars[0];
    await waitFor(() => handler.online);
    await platform.stop();
    assert.equal(shown.length, 1);
    assert.equal(shown[0][0], 'sb-test-3');
    if (via === 'homekit') {
      assert.equal(shown[0][1], null, 'HomeKit only: nothing over Matter');
      assert.equal(api.registered.length, 1);
      continue;
    }
    const what = shown[0][1];
    assert.equal(what.name, 'Majlis Soundbar');
    assert.equal(what.accessory, handler.accessory);
    assert.equal(what.online(), true);
    const S = api.hap.Service;
    assert.deepEqual(what.accessory.services.filter((s) => s.UUID === S.Switch.UUID || s.UUID === S.Lightbulb.UUID).map((s) => s.subtype).sort(), ['input:E_ARC', 'power', 'volume']);
    assert.ok(touched.includes('sb-test-3'), 'a change is passed on to Matter');
  }
});

test('a soundbar that calls itself a TV on the info page is told apart by its IP control (2.0.33)', async (t) => {
  const http = await import('node:http');
  const page = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      device: { type: 'Samsung SmartTV', name: 'Living room', modelName: '25_PONTUSM_AV', model: '25_PONTUSM_AV', id: 'uuid:0000-test' },
      type: 'Samsung SmartTV',
    }));
  });
  await new Promise((r) => page.listen(0, '127.0.0.1', r));
  const bar = await fakeSoundbar();
  t.after(() => { page.close(); bar.close(); });
  const httpPort = page.address().port;
  const tizen = await import('../src/tv/tizenClient.js');
  assert.equal((await tizen.tvInfo('127.0.0.1', { httpPort })).soundbar, false, 'a running TV is never asked');
  assert.equal((await tizen.tvInfo('127.0.0.1', { httpPort, soundbarPort: bar.port })).soundbar, true);
  const closed = net.createServer();
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const closedPort = closed.address().port;
  await new Promise((r) => closed.close(r));
  assert.equal((await tizen.tvInfo('127.0.0.1', { httpPort, soundbarPort: closedPort })).soundbar, false, 'a TV: nothing on that port');
  assert.equal(bar.issued, 0, 'the check takes no token');
  assert.equal(isSoundbar({ name: '[AV] Samsung Soundbar Q750F' }), true);
  assert.equal(isSoundbar({ model: '22_KANTSU2E_SB' }), true);
  assert.equal(isSoundbar({ model: 'QA65QN70F', name: 'Samsung Q70 Series', type: 'Samsung SmartTV' }), false);
});

test('a TV that answers something else on port 1516 stays a TV; a TV model code is never asked (2.0.35, issue #12)', async (t) => {
  const http = await import('node:http');
  const https = await import('node:https');
  const { racCredentials } = await import('../src/legacy/rac.js');
  const { isTvModelCode, readsAsSoundbarRpc } = await import('../src/soundbar/client.js');
  const cred = await racCredentials(tmpDir());
  // Some other HTTPS service on the soundbar's port, as a TV may have.
  let asked = 0;
  const other = https.createServer({ cert: cred.cert, key: cred.key }, (req, res) => {
    asked += 1;
    req.resume();
    req.on('end', () => res.writeHead(404, { 'Content-Type': 'text/html' }).end('<html>Not Found</html>'));
  });
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  let model = 'QN65S90CAFXZA';
  const page = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      device: { type: 'Samsung SmartTV', name: 'Living room TV', modelName: model, model: '23_PONTUSM_OLED', id: 'uuid:0000-test' },
    }));
  });
  await new Promise((r) => page.listen(0, '127.0.0.1', r));
  const bar = await fakeSoundbar();
  t.after(() => { page.close(); other.close(); bar.close(); });
  const httpPort = page.address().port;
  const tizen = await import('../src/tv/tizenClient.js');
  assert.equal((await tizen.tvInfo('127.0.0.1', { httpPort, soundbarPort: other.address().port })).soundbar, false, 'a TV model code is a TV');
  assert.equal((await tizen.tvInfo('127.0.0.1', { httpPort, soundbarPort: bar.port })).soundbar, false, 'not even where a soundbar answers');
  assert.equal(asked, 0, 'a TV model code is not asked');
  model = '23_PONTUSM_OLED';
  assert.equal((await tizen.tvInfo('127.0.0.1', { httpPort, soundbarPort: other.address().port })).soundbar, false, 'an answer that is not the soundbar JSON-RPC');
  assert.equal(asked, 1);
  assert.equal((await tizen.tvInfo('127.0.0.1', { httpPort, soundbarPort: bar.port })).soundbar, true, 'a soundbar calling itself a TV is still found');
  for (const m of ['QN65S90CAFXZA', 'UE55TU7100', 'QA65QN70F', 'QE55Q80B', 'UN43TU8000', 'GQ55Q80TGT', 'KQ65QC80AFXKR']) {
    assert.equal(isTvModelCode(m), true, m);
  }
  for (const m of ['HW-QS750F', '25_PONTUSM_AV', '22_KANTSU2E_SB', '', null]) {
    assert.equal(isTvModelCode(m), false, String(m));
  }
  assert.equal(readsAsSoundbarRpc(200, '{"code":-32700,"message":"Parse error"}'), true);
  assert.equal(readsAsSoundbarRpc(200, '{"jsonrpc":"2.0","id":1,"result":{"power":"powerOn"}}'), true);
  assert.equal(readsAsSoundbarRpc(200, '<html></html>'), false);
  assert.equal(readsAsSoundbarRpc(401, '{"code":1}'), false);
  assert.equal(readsAsSoundbarRpc(200, '{"status":"ok"}'), false);
});
