// Experimental support for air conditioners on the older TCP 8888 interface, against a stand-in
// unit that behaves as the public descriptions of that interface say.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { describeDevice } from '../src/capabilities/index.js';
import { acCommand, buildAcModel } from '../src/capabilities/ac.js';
import { pluginPaths } from '../src/storage.js';
import { SamsungLocalPlatform } from '../src/platform.js';
import { PLATFORM_NAME } from '../src/settings.js';
import { makeApi, quietLog } from './support.js';
import {
  RacHelper, capsOf, identityOf, offerOf, racCredentials, racDetect, racRequest, requestToken, saveToken, toRequest, toResources, tokenFor,
} from '../src/legacy/rac.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rac-'));

const SAMPLE = () => ({
  Devices: [{
    Operation: { power: 'Off' },
    Mode: { modes: ['Cool'], options: ['Comode_Off', 'Sleep_0', 'Autoclean_Off', 'Spi_Off', 'Light_On', 'Volume_100'] },
    Temperatures: [{ current: 27, desired: 24, unit: 'Celsius' }],
    Wind: { speedLevel: 0, direction: 'Fix' },
  }],
});

/** A stand-in unit: GET /devices with a token, the PUTs, and the token handed out on "power on". */
async function fakeUnit({ token = 'tok-123', handOut = 'callback', refuse = [], maxFan = 4, noFan = [] } = {}) {
  const state = SAMPLE();
  const puts = [];
  const cred = await racCredentials(tmp());
  let tokenPort = null;
  const server = https.createServer({ cert: cred.cert, key: cred.key }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      const d = state.Devices[0];
      if (req.method === 'POST' && req.url === '/devicetoken/request') {
        if (handOut === 'never') {
          res.writeHead(200); res.end('{}'); return;
        }
        if (handOut === 'answer') {
          res.writeHead(200); res.end(JSON.stringify({ DeviceToken: token })); return;
        }
        res.writeHead(200); res.end('{}');
        // "Switched on with the remote" a moment later: the token goes back on TCP 8889.
        setTimeout(() => {
          const r = https.request({ host: '127.0.0.1', port: tokenPort, method: 'POST', path: '/devicetoken/response', rejectUnauthorized: false,
            headers: { 'Content-Type': 'application/json' } }, (x) => x.resume());
          r.on('error', () => {});
          r.end(JSON.stringify({ DeviceToken: token }));
        }, 100);
        return;
      }
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401); res.end('{}'); return;
      }
      if (req.method === 'GET' && req.url === '/devices') {
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(state)); return;
      }
      puts.push({ url: req.url, body });
      if (req.url === '/devices/0') { d.Operation = { ...d.Operation, ...body.Operation }; }
      if (req.url === '/devices/0/mode' && body.modes) {
        // A mode the unit does not have is refused, as a cooling-only unit refuses Heat.
        if (refuse.includes(body.modes[0])) { res.writeHead(400); res.end('{}'); return; }
        d.Mode.modes = body.modes;
      }
      if (req.url === '/devices/0/mode' && body.options) {
        for (const o of body.options) {
          const k = o.split('_')[0];
          d.Mode.options = [...d.Mode.options.filter((x) => x.split('_')[0] !== k), o];
        }
      }
      if (req.url === '/devices/0/temperatures/0') { d.Temperatures[0].desired = body.desired; }
      if (req.url === '/devices/0/wind') {
        if (Number(body.speedLevel) > maxFan || noFan.includes(Number(body.speedLevel))) { res.writeHead(400); res.end('{}'); return; }
        d.Wind = { ...d.Wind, ...body };
      }
      res.writeHead(200); res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port, state, puts, token,
    setTokenPort: (p) => { tokenPort = p; },
    close: () => new Promise((r) => server.close(r)),
  };
}

const freePort = () => new Promise((resolve) => {
  const s = https.createServer();
  s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

test('8888: the unit\'s answer becomes the resources of a newer air conditioner, and the same rules read it', () => {
  const resources = toResources(SAMPLE());
  const d = describeDevice(identityOf(SAMPLE(), { host: '10.0.0.7', mac: 'AA:BB:CC:00:11:22' }), resources);
  assert.equal(d.kind, 'airConditioner');
  assert.equal(d.deviceId, 'rac-aabbcc001122');
  const { state, supports } = buildAcModel(resources);
  assert.equal(state.power, false);
  assert.equal(state.mode, 'cool');
  assert.equal(state.currentTemperature, 27);
  assert.equal(state.targetTemperature, 24);
  assert.equal(state.fan, 'auto');
  // 1.9.16: a unit that lists no modes is taken as cooling only until the owner says otherwise, with three fan speeds.
  assert.ok(!supports.modes.heat && supports.modes.cool && supports.modes.fan, 'cooling only when the unit lists none');
  assert.deepEqual(Object.keys(supports.fan.speeds), ['auto', 'low', 'medium', 'high']);
  const asked = buildAcModel(toResources(SAMPLE(), { heat: true, fans: 4 })).supports;
  assert.ok(asked.modes.heat, 'heat when the owner says the remote has it');
  assert.deepEqual(Object.keys(asked.fan.speeds), ['auto', 'low', 'medium', 'high', 'turbo']);
  assert.deepEqual(Object.keys(buildAcModel(toResources(SAMPLE(), { fans: 2 })).supports.fan.speeds), ['auto', 'low', 'high']);
});

test('8888: what the unit says itself wins over the owner\'s answers, and the settings are told which is which', () => {
  const own = SAMPLE(); own.Devices[0].Mode.supportedModes = ['Cool', 'Dry', 'Auto']; own.Devices[0].Wind.maxSpeedLevel = 3;
  assert.deepEqual(capsOf(own), { modes: ['Cool', 'Dry', 'Auto'], fans: 3 });
  assert.deepEqual(capsOf(SAMPLE()), { modes: null, fans: null });
  const o = offerOf(own, { heat: true, fans: 4 });
  assert.deepEqual([o.modes, o.fans, o.reported], [['Cool', 'Dry', 'Auto'], ['0', '1', '2', '3'], { modes: true, fans: true }]);
  const caps = toResources(SAMPLE(), { heat: true, fans: 2 })['/legacy/reported/0'].caps;
  assert.deepEqual([caps.reported, caps.chosen, caps.fans], [{ modes: false, fans: false }, { heat: true, fans: 2 }, 2]);
});

test('8888: "find out" tries each mode and fan speed while the unit runs, keeps what it took, and puts its own back', async (t) => {
  const unit = await fakeUnit({ refuse: ['Heat'], maxFan: 3 });
  t.after(() => unit.close());
  const cred = await racCredentials(tmp());
  const base = { host: '127.0.0.1', port: unit.port, token: unit.token, cred, settleMs: 5 };
  await assert.rejects(racDetect(base), { code: 'ac_off' }); // switched off: nothing is tried
  assert.equal(unit.puts.length, 0);
  unit.state.Devices[0].Operation.power = 'On'; unit.state.Devices[0].Mode.modes = ['Dry']; unit.state.Devices[0].Wind.speedLevel = 2;
  const found = await racDetect(base);
  assert.deepEqual(found, { modes: ['Cool', 'Dry', 'Wind', 'Auto'], heat: false, fans: 3 });
  // Back as it was.
  assert.deepEqual([unit.state.Devices[0].Mode.modes, unit.state.Devices[0].Wind.speedLevel], [['Dry'], 2]);
});

test('8888: "find out" tries every fan speed, so a unit with two speeds (low and high) is found too', async (t) => {
  const two = await fakeUnit({ maxFan: 3, noFan: [2] });
  t.after(() => two.close());
  const cred = await racCredentials(tmp());
  two.state.Devices[0].Operation.power = 'On';
  assert.equal((await racDetect({ host: '127.0.0.1', port: two.port, token: two.token, cred, settleMs: 5 })).fans, 2);
  // A pattern the settings cannot offer leaves the owner's answer in place.
  const odd = await fakeUnit({ maxFan: 2 });
  t.after(() => odd.close());
  odd.state.Devices[0].Operation.power = 'On';
  assert.equal((await racDetect({ host: '127.0.0.1', port: odd.port, token: odd.token, cred, settleMs: 5 })).fans, null);
});

test('8888: every write of the air-conditioner rules becomes the unit\'s own request, and nothing else is sent', () => {
  const model = buildAcModel(toResources(SAMPLE(), { heat: true, fans: 4 }));
  const req = (kind, value) => acCommand(model, kind, value).map((w) => toRequest(w.path, w.body));
  assert.deepEqual(req('power', true), [{ method: 'PUT', path: '/devices/0', json: { Operation: { power: 'On' } } }]);
  assert.deepEqual(req('mode', 'heat'), [{ method: 'PUT', path: '/devices/0/mode', json: { modes: ['Heat'] } }]);
  assert.deepEqual(req('targetTemperature', 22), [{ method: 'PUT', path: '/devices/0/temperatures/0', json: { desired: 22 } }]);
  assert.deepEqual(req('fan', 'high'), [{ method: 'PUT', path: '/devices/0/wind', json: { speedLevel: 3 } }]);
  // The first version works the basics only; the rest is listed, not offered and never sent.
  assert.equal(model.supports.presets, undefined);
  assert.equal(model.supports.swing, undefined);
  assert.ok(!model.supports.light);
  assert.equal(toRequest(['mode', 'vs', '0'], { 'x.com.samsung.da.options': ['Comode_Quiet'] }), null);
  assert.equal(toRequest(['light', 'vs', '0'], { mode: 'On' }), null);
  const d = describeDevice(identityOf(SAMPLE(), { host: '10.0.0.7' }), toResources(SAMPLE()));
  assert.ok(d.unknownResources.includes('/legacy/reported/0'), 'what else it reports is listed as reported but not used yet');
});

test('8888: the token comes back on TCP 8889 once the unit is switched on, or in the answer itself', async (t) => {
  const unit = await fakeUnit();
  t.after(() => unit.close());
  const cred = await racCredentials(tmp());
  const listenPort = await freePort();
  unit.setTokenPort(listenPort);
  assert.equal(await requestToken({ host: '127.0.0.1', port: unit.port, cred, listenPort, timeoutMs: 5000 }), 'tok-123');
  const direct = await fakeUnit({ token: 'tok-direct', handOut: 'answer' });
  t.after(() => direct.close());
  assert.equal(await requestToken({ host: '127.0.0.1', port: direct.port, cred, listenPort: await freePort(), timeoutMs: 5000 }), 'tok-direct');
  const silent = await fakeUnit({ handOut: 'never' });
  t.after(() => silent.close());
  await assert.rejects(requestToken({ host: '127.0.0.1', port: silent.port, cred, listenPort: await freePort(), timeoutMs: 400 }),
    (err) => err.code === 'token_timeout');
});

test('8888: read, write and "No Response" through the same helper language the appliances use', async (t) => {
  const unit = await fakeUnit();
  t.after(() => unit.close());
  const paths = pluginPaths(tmp());
  saveToken(paths, 'rac-test', { host: '127.0.0.1', token: unit.token });
  assert.equal(tokenFor(paths, { host: '127.0.0.1' }).deviceId, 'rac-test');
  assert.ok(!JSON.stringify(fs.readdirSync(paths.root)).includes('tok-'), 'the token is not in a file name');
  const helper = new RacHelper({ paths, readAfterWriteMs: 50 });
  t.after(() => helper.stop());
  const probe = await helper.request('probe', { host: '127.0.0.1', port: unit.port, id: 'rac-test' });
  assert.equal(probe.identity.di, 'rac-test');
  const states = [];
  const statuses = [];
  helper.on('state', (m) => states.push(m));
  helper.on('status', (m) => statuses.push(m));
  await helper.request('open', { key: 'rac-test', host: '127.0.0.1', port: unit.port, pollInterval: 1 });
  await waitFor(() => states.length >= 1);
  assert.equal(statuses[0].online, true);
  const r = await helper.request('write', { key: 'rac-test', path: ['power', 'vs', '0'], body: { 'x.com.samsung.da.power': 'On' } });
  assert.equal(r.accepted, true);
  await waitFor(() => states.at(-1).resources['/power/vs/0']['x.com.samsung.da.power'] === 'On');
  const no = await helper.request('write', { key: 'rac-test', path: ['light', 'vs', '0'], body: { mode: 'On' } });
  assert.deepEqual([no.accepted, no.code], [false, 'unsupported']);
  // The unit goes away: "No Response" at the first silent reading.
  await unit.close();
  await waitFor(() => statuses.some((s) => s.online === false && s.error?.stalled), 8000);
});

test('8888: a unit that refuses the token says so plainly', async (t) => {
  const unit = await fakeUnit();
  t.after(() => unit.close());
  const paths = pluginPaths(tmp());
  saveToken(paths, 'rac-test', { host: '127.0.0.1', token: 'wrong' });
  await assert.rejects(new RacHelper({ paths }).request('probe', { host: '127.0.0.1', port: unit.port, id: 'rac-test' }), (err) => err.code === 'token_rejected');
  const cred = await racCredentials(tmp());
  assert.equal((await racRequest({ host: '127.0.0.1', port: unit.port, path: '/devices', token: unit.token, cred })).status, 200);
});

test('8888: configured, it is an air-conditioner accessory with the same tiles, and needs no engine', async (t) => {
  const unit = await fakeUnit();
  t.after(() => unit.close());
  const storage = tmp();
  saveToken(pluginPaths(storage), 'rac-test', { host: '127.0.0.1', token: unit.token });
  const api = makeApi(storage);
  const platform = new SamsungLocalPlatform(quietLog, { platform: PLATFORM_NAME, pollInterval: 4,
    devices: [{ host: '127.0.0.1', port: unit.port, id: 'rac-test', name: 'Old AC', protocol: 'rac8888', racCaps: { heat: true, fans: 4 } }] }, api,
  { createHelper: () => { throw new Error('the engine is not needed'); }, startGapMs: 0, startSettleMs: 0 });
  t.after(() => platform.stop());
  await platform.start();
  await waitFor(() => platform.devices.get('rac-test')?.link.online && platform.devices.get('rac-test').link.resources, 8000);
  const { handler } = platform.devices.get('rac-test');
  const C = api.hap.Characteristic;
  // A new setup shows it as an air conditioner, as any other unit.
  assert.equal(handler.services.get('heaterCooler').getCharacteristic(C.CurrentTemperature).value, 27);
  await handler.services.get('fan').getCharacteristic(C.Active).handleSetRequest(1);
  await waitFor(() => unit.puts.some((p) => p.url === '/devices/0' && p.body.Operation.power === 'On'), 8000);
  assert.ok(!JSON.stringify(platform.config).includes(unit.token), 'the token is never in the settings');
  // The owner's answers in the settings reach the readings: Heat is offered, with four speeds (1.9.16).
  const sup = platform.devices.get('rac-test').link.resources['/mode/vs/0']['x.com.samsung.da.supportedModes'];
  assert.ok(sup.includes('Heat'), `modes ${sup}`);
  assert.equal(platform.devices.get('rac-test').link.resources['/wind/strength/vs/0']['x.com.samsung.da.supportedModes'].length, 5);
});

test('8888: the old TLS 1.0 these units speak works, with the plugin\'s own client certificate, for them only', async (t) => {
  const cred = await racCredentials(tmp());
  const server = https.createServer({ cert: cred.cert, key: cred.key, minVersion: 'TLSv1', maxVersion: 'TLSv1', ciphers: 'AES128-SHA:@SECLEVEL=0',
    requestCert: true, rejectUnauthorized: false }, (req, res) => {
    res.end(JSON.stringify({ Devices: [{}], proto: req.socket.getProtocol(), clientCert: Boolean(req.socket.getPeerCertificate()?.subject) }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { body } = await racRequest({ host: '127.0.0.1', port: server.address().port, path: '/devices', cred });
  assert.deepEqual([body.proto, body.clientCert], ['TLSv1', true]);
});

async function waitFor(check, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) { throw new Error('waitFor: condition not met in time'); }
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('8888: the automatic look lists an address that takes TLS on that port as a candidate, and nothing else', async (t) => {
  const { scanNetwork } = await import('../src/scan.js');
  const unit = await fakeUnit();
  t.after(() => unit.close());
  const found = await scanNetwork({ hosts: ['127.0.0.1'], olderPort: unit.port, ocfPort: 1, tvPort: 1, waitMs: 100, tvTimeoutMs: 200 });
  assert.deepEqual(found.older, ['127.0.0.1']);
  const none = await scanNetwork({ hosts: ['127.0.0.1'], olderPort: 1, ocfPort: 1, tvPort: 1, waitMs: 100, tvTimeoutMs: 200 });
  assert.deepEqual(none.older, []);
});

test('8888: what an earlier plugin holds is read only, and its certificate is kept as a copy that outlives it', async () => {
  const { olderPluginEntries, keepCertificate } = await import('../src/legacy/rac.js');
  const dir = tmp();
  const cred = await racCredentials(tmp());
  const theirs = path.join(dir, 'theirs.pem');
  fs.writeFileSync(theirs, cred.cert);
  const file = path.join(dir, 'config.json');
  const config = { accessories: [{ accessory: 'SamsungAirconditioner', name: 'Hall', ip: '192.168.1.201', token: 'tok-abcdef', patchCert: theirs }, { accessory: 'Lamp', ip: '192.168.1.9', token: 'abcdefgh' }],
    platforms: [{ platform: PLATFORM_NAME, devices: [{ host: '192.168.1.77', token: 'not-ours-to-read' }] }] };
  fs.writeFileSync(file, JSON.stringify(config));
  const before = fs.readFileSync(file, 'utf8');
  assert.deepEqual(olderPluginEntries(file, { ownPlatform: PLATFORM_NAME }), [{ host: '192.168.1.201', token: 'tok-abcdef', certFile: theirs, name: 'Hall' }]);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the settings are only read');
  const paths = pluginPaths(tmp());
  const copy = keepCertificate(paths, theirs);
  assert.ok(copy.startsWith(paths.credentials));
  fs.rmSync(theirs); // the earlier plugin is removed
  assert.ok((await racCredentials(paths.credentials, copy)).cert.includes('BEGIN CERTIFICATE'), 'the copy still serves');
  fs.writeFileSync(theirs, 'not a certificate');
  assert.throws(() => keepCertificate(paths, theirs), (err) => err.code === 'cert_file');
});
