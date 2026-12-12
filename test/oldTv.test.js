import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { SamsungLocalPlatform } from '../src/platform.js';
import { PLATFORM_NAME } from '../src/settings.js';
import { ensureDir, pluginPaths, readJson, writeJson } from '../src/storage.js';
import { makeApi, quietLog, tmpDir } from './support.js';
import { fakeTv } from './support-tv.js';
import { OldRemote, isOldIdentity, oldConfirmPin, oldEncryption, oldInstallCommand, oldRequestPin } from '../src/tv/oldRemote.js';

/**
 * A stand-in for the library's encryption: the same seven functions, with text in place of
 * ciphers, so the conversation with the TV is tested without the library being installed.
 */
function fakeEncryption() {
  return {
    generateServerHello: (userId, pin) => `hello:${userId}:${pin}`,
    parseClientHello: (text) => (text === 'client-hello-ok' ? 0 : -1),
    generateServerAcknowledge: () => 'server-ack',
    parseClientAcknowledge: (text) => text === 'client-ack-ok',
    getKey: () => 'aa'.repeat(16),
    encryptData: (key, session, data) => ({ body: JSON.stringify({ key, data }), Session_Id: Number(session) }),
    decryptData: (key, data) => String(data),
  };
}

/** A fake 2014 TV: the PIN page and pairing steps on one port, the remote socket on another. */
async function fakeOldTv({ pin = '1234', answerDuid = true } = {}) {
  const tv = { pinShown: false, pinHidden: false, keys: [], frames: [], sockets: 0 };
  const pair = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://tv');
      if (url.pathname === '/ws/apps/CloudPINPage' && req.method === 'POST') { tv.pinShown = true; return res.end('ok'); }
      if (url.pathname === '/ws/apps/CloudPINPage/run' && req.method === 'DELETE') { tv.pinHidden = true; return res.end('ok'); }
      if (url.pathname === '/ws/pairing') {
        const step = url.searchParams.get('step');
        if (step === '0') { return res.end('ok'); }
        const sent = JSON.parse(body).auth_Data;
        if (step === '1') {
          const good = sent.GeneratorServerHello === `hello:654321:${pin}`;
          return res.end(JSON.stringify({ auth_data: JSON.stringify({ request_id: '7', GeneratorClientHello: good ? 'client-hello-ok' : 'bad' }) }));
        }
        if (step === '2') {
          const good = sent.request_id === '7' && sent.ServerAckMsg === 'server-ack';
          return res.end(JSON.stringify({ auth_data: JSON.stringify({ session_id: '42', ClientAckMsg: good ? 'client-ack-ok' : 'bad' }) }));
        }
      }
      res.statusCode = 404; return res.end();
    });
  });
  const socket = http.createServer((req, res) => {
    if (req.url.startsWith('/common/1.0.0/service/startService')) { return res.end('ok'); }
    if (req.url === '/socket.io/1') { return res.end('abc123:60:60:websocket'); }
    res.statusCode = 404; return res.end();
  });
  const wss = new WebSocketServer({ server: socket });
  wss.on('connection', (ws, req) => {
    tv.sockets += 1;
    assert.equal(req.url, '/socket.io/1/websocket/abc123');
    ws.send('1::');
    ws.on('message', (raw) => {
      const data = String(raw);
      tv.frames.push(data);
      if (!data.startsWith('5::/com.samsung.companion:')) { return; }
      const event = JSON.parse(data.slice('5::/com.samsung.companion:'.length));
      const sent = JSON.parse(event.args[0].body).data;
      if (sent.body?.api === 'GetDUID' && answerDuid) {
        ws.send(`5::/com.samsung.companion:${JSON.stringify({ name: 'receiveCommon', args: JSON.stringify({ plugin: 'NNavi', api: 'GetDUID', result: 'duid-9' }) })}`);
      }
      if (sent.body?.api === 'SendRemoteKey') {
        tv.keys.push([sent.body.param1, sent.body.param3]);
      }
    });
  });
  await new Promise((r) => pair.listen(0, '127.0.0.1', r));
  await new Promise((r) => socket.listen(0, '127.0.0.1', r));
  tv.pairPort = pair.address().port;
  tv.socketPort = socket.address().port;
  tv.close = () => { for (const c of wss.clients) { c.terminate(); } wss.close(); pair.close(); socket.close(); };
  return tv;
}

const waitFor = async (fn, ms = 3000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) { throw new Error('waited too long'); } await new Promise((r) => setTimeout(r, 15)); } };

test('older TV: the PIN is asked for, the right one pairs and the page is taken off the screen', async (t) => {
  const tv = await fakeOldTv();
  t.after(() => tv.close());
  await oldRequestPin('127.0.0.1', { pairPort: tv.pairPort });
  assert.equal(tv.pinShown, true);
  const identity = await oldConfirmPin('127.0.0.1', '1234', fakeEncryption(), { pairPort: tv.pairPort });
  assert.deepEqual(identity, { old: true, sessionId: '42', aesKey: 'aa'.repeat(16) });
  assert.equal(isOldIdentity(identity), true);
  assert.equal(isOldIdentity('a-newer-tv-token'), false);
  assert.equal(isOldIdentity(null), false);
  assert.equal(tv.pinHidden, true);
});

test('older TV: a wrong PIN is said plainly, and a TV that does not answer too', async (t) => {
  const tv = await fakeOldTv();
  t.after(() => tv.close());
  await assert.rejects(oldConfirmPin('127.0.0.1', '9999', fakeEncryption(), { pairPort: tv.pairPort }), { code: 'tv_pin_wrong' });
  const closed = tv.pairPort;
  tv.close();
  await assert.rejects(oldRequestPin('127.0.0.1', { pairPort: closed, timeoutMs: 800 }), { code: 'tv_unreachable' });
});

test('older TV: the remote opens once the TV names itself, and a key goes to it encrypted', async (t) => {
  const tv = await fakeOldTv();
  const remote = new OldRemote({ host: '127.0.0.1', identity: { old: true, sessionId: '42', aesKey: 'aa'.repeat(16) }, encryption: fakeEncryption(), socketPort: tv.socketPort, idleMs: 60_000 });
  t.after(() => { remote.close(); tv.close(); });
  assert.equal(remote.connected, false);
  await remote.key('KEY_VOLUP');
  assert.equal(remote.connected, true);
  await remote.key('KEY_MUTE');
  await waitFor(() => tv.keys.length === 2);
  assert.deepEqual(tv.keys, [['duid-9', 'KEY_VOLUP'], ['duid-9', 'KEY_MUTE']]);
  assert.equal(tv.sockets, 1, 'the second key used the open channel');
  assert.equal(tv.frames[0], '1::/com.samsung.companion');
  await assert.rejects(remote.pointer(1, 1), { code: 'tv_old_no_pointer' });
  await assert.rejects(remote.text('x'), { code: 'tv_old_no_text' });
  remote.close();
  assert.equal(remote.connected, false);
});

test('older TV: a channel that never opens ends in time, and a missing library is named', async (t) => {
  const tv = await fakeOldTv({ answerDuid: false });
  const identity = { old: true, sessionId: '42', aesKey: 'aa'.repeat(16) };
  const quiet = new OldRemote({ host: '127.0.0.1', identity, encryption: fakeEncryption(), socketPort: tv.socketPort, connectMs: 400 });
  t.after(() => { quiet.close(); tv.close(); });
  await assert.rejects(quiet.key('KEY_MUTE'), { code: 'tv_timeout' });
  const bare = new OldRemote({ host: '127.0.0.1', identity, roots: ['/nonexistent-folder'], socketPort: tv.socketPort });
  await assert.rejects(bare.key('KEY_MUTE'), { code: 'tv_old_library' });
  assert.equal(oldEncryption(['/nonexistent-folder']), null);
  assert.equal(oldInstallCommand('/var/lib/homebridge'), 'npm install --prefix "/var/lib/homebridge" samsung-remote-pin-paired');
});

test('older TV in Apple Home: a TV paired with a PIN gets its keys over the older channel, and its pairing is left as it is', async (t) => {
  const info = await fakeTv(); // answers the status question, as these TVs do
  const old = await fakeOldTv();
  const storage = tmpDir();
  const paths = pluginPaths(storage);
  const identity = { old: true, sessionId: '42', aesKey: 'aa'.repeat(16) };
  ensureDir(paths.root);
  writeJson(paths.tvTokens, { 'tv-tv-test-1': identity });
  const api = makeApi(storage);
  const platform = new SamsungLocalPlatform(quietLog,
    { platform: PLATFORM_NAME, devices: [{ host: '127.0.0.1', id: 'tv-tv-test-1', type: 'tv', tvMode: 'tile', name: 'Majlis TV' }] }, api,
    { tv: { ports: { ...info.ports, screenPort: 1 }, pollMs: 60, oldOptions: { encryption: fakeEncryption(), socketPort: old.socketPort } },
      appleRemote: { advertise: false }, createHelper: () => { throw new Error('a TV must not need the Python helper'); } });
  await platform.start();
  t.after(() => { platform.stop(); info.close(); old.close(); });
  const handler = platform.tvs[0];
  assert.equal(handler.oldChannel, true);
  const C = api.hap.Characteristic;
  const tile = handler.services.get('tv');
  await waitFor(() => tile.getCharacteristic(C.Active).value === 1);
  await tile.getCharacteristic(C.RemoteKey).handleSetRequest(C.RemoteKey.ARROW_UP);
  await waitFor(() => old.keys.length === 1);
  assert.deepEqual(old.keys, [['duid-9', 'KEY_UP']]);
  assert.equal(info.keys.length, 0, 'nothing went over the newer channel');
  // Off has its own key on this channel: the toggle key of newer TVs does nothing here.
  await tile.getCharacteristic(C.Active).handleSetRequest(0);
  await waitFor(() => old.keys.length === 2);
  assert.deepEqual(old.keys[1], ['duid-9', 'KEY_POWEROFF']);
  assert.deepEqual(readJson(paths.tvTokens)['tv-tv-test-1'], identity);
});

test('older TV in Apple Home: switching on a TV that is off the network says why, with no talk of a missing address', async (t) => {
  const info = await fakeTv();
  const storage = tmpDir();
  const paths = pluginPaths(storage);
  ensureDir(paths.root);
  writeJson(paths.tvTokens, { 'tv-tv-test-1': { old: true, sessionId: '42', aesKey: 'aa'.repeat(16) } });
  const api = makeApi(storage);
  const warned = [];
  const log = { ...quietLog, warn: (m) => warned.push(String(m)) };
  const closedPorts = { ...info.ports, screenPort: 1 };
  info.close(); // the TV is off: nothing answers
  const platform = new SamsungLocalPlatform(log,
    { platform: PLATFORM_NAME, devices: [{ host: '127.0.0.1', id: 'tv-tv-test-1', type: 'tv', tvMode: 'tile', name: 'Majlis TV' }] }, api,
    { tv: { ports: closedPorts, pollMs: 60, oldOptions: { encryption: fakeEncryption(), socketPort: 1 } },
      appleRemote: { advertise: false }, createHelper: () => { throw new Error('a TV must not need the Python helper'); } });
  await platform.start();
  t.after(() => platform.stop());
  const C = api.hap.Characteristic;
  const tile = platform.tvs[0].services.get('tv');
  await assert.rejects(tile.getCharacteristic(C.Active).handleSetRequest(1));
  assert.ok(warned.some((m) => /leaves the network when it is off/.test(m)), warned.join(' | '));
  assert.ok(!warned.some((m) => /MAC/.test(m)));
});
