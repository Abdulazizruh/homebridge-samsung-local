import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { createRequire } from 'node:module';
import { HelperClient } from '../src/runtime/helperClient.js';
import { fixture, quietLog, root, tmpDir, waitFor } from './support.js';

const require = createRequire(import.meta.url);
const { SimAppliance } = require('./sim/appliance.js');
const { mintEcdsaServerCertificate } = require('../engine/vendor/auth/cert.js');
const { decodeCbor } = require('../engine/vendor/ocf/cbor.js');

const V = 'x.com.samsung.da.';

/** A simulated appliance speaking real DTLS and CoAP, fed from a capture. */
async function appliance(name, { device1 = null, trailing = null, unreadable = null } = {}) {
  const fx = fixture(name);
  const resources = { ...structuredClone(fx.resources), '/oic/d': { di: fx.identity.di, rt: fx.identity.types, n: 'sim' } };
  const device0 = [{ rt: ['oic.wk.col'] }, ...Object.entries(fx.resources).map(([href, rep]) => ({ href, rep }))];
  const sim = new SimAppliance({ resources, device0, device1, trailing, unreadable });
  const { certPem, keyPem } = await mintEcdsaServerCertificate();
  await sim.start(certPem, keyPem);
  return { sim, di: fx.identity.di, resources };
}

function engine(credDir = tmpDir()) {
  const events = [];
  const helper = new HelperClient({
    command: process.execPath,
    args: [path.join(root, 'engine', 'bridge.mjs')],
    env: { SAMSUNG_LOCAL_CRED_DIR: credDir, SAMSUNG_LOCAL_NO_FIXED_PORT: '1' },
    restartDelaysMs: [],
    log: quietLog,
  });
  for (const ev of ['status', 'state', 'moved']) { helper.on(ev, (e) => events.push(e)); }
  return { helper, events, credDir };
}

test('JavaScript engine: real DTLS handshake, identity and resources from the appliance', async (t) => {
  const { sim, di } = await appliance('ac_windfree');
  const { helper } = engine();
  t.after(async () => { await helper.stop(); await sim.close(); });
  await helper.start();
  const hello = await helper.request('hello', {});
  assert.equal(hello.engine, 'javascript');
  const result = await helper.request('probe', { host: '127.0.0.1', port: sim.port }, 30_000);
  assert.equal(result.identity.di, di);
  assert.ok(result.identity.types.includes('oic.d.airconditioner'));
  assert.equal(result.readMode, 'batch');
  assert.equal(result.resources['/power/vs/0'][`${V}power`], fixture('ac_windfree').resources['/power/vs/0'][`${V}power`]);
});

test('JavaScript engine: session events, a write that reaches the appliance, and the certificate kept on disk', async (t) => {
  const { sim, di } = await appliance('ac_windfree');
  const { helper, events, credDir } = engine();
  t.after(async () => { await helper.stop(); await sim.close(); });
  await helper.start();
  await helper.request('open', { key: di, host: '127.0.0.1', port: sim.port, expectedDi: di, pollInterval: 2, push: true });
  await waitFor(() => events.some((e) => e.ev === 'status' && e.online), 20_000);
  await waitFor(() => events.some((e) => e.ev === 'state' && e.resources?.['/power/vs/0']), 20_000);
  // Push registrations are confirmed by the appliance and reported with the readings.
  await waitFor(() => events.some((e) => e.ev === 'state' && e.pushes > 0), 30_000);
  const answer = await helper.request('write', { key: di, path: ['power', 'vs', '0'], body: { [`${V}power`]: 'On' } }, 20_000);
  assert.equal(answer.accepted, true);
  // No reading right after a command (smartthings-local and LocalThings wait
  // about 4 s): the next one comes after that, though polling is every 2 s.
  const wrote = Date.now();
  const before = events.length;
  await waitFor(() => events.slice(before).some((e) => e.ev === 'state'), 20_000);
  assert.ok(Date.now() - wrote >= 3800, `read ${Date.now() - wrote} ms after the command`);
  assert.equal(sim.writes.length, 1);
  assert.equal(sim.writes[0].href, '/power/vs/0');
  assert.deepEqual(decodeCbor(sim.writes[0].payload), { [`${V}power`]: 'On' });
  const fs = await import('node:fs');
  assert.ok(fs.readFileSync(path.join(credDir, 'client.pem'), 'utf8').includes('BEGIN CERTIFICATE'));
  assert.equal(fs.statSync(path.join(credDir, 'client.key')).mode & 0o077, 0);
});

const TOP_STATE = { [`${V}state`]: 'Run', [`${V}progress`]: 'Drying', [`${V}remainingTime`]: '00:25:00', [`${V}supportedProgress`]: ['None', 'Drying', 'Cooling', 'Finish'] };

test('JavaScript engine: a second compartment (/device/1) is read with the washer, under its own prefix', async (t) => {
  const device1 = [{ rt: ['oic.wk.col'] }, { href: '/operational/state/vs/1', rep: TOP_STATE }];
  const { sim } = await appliance('washer_topload', { device1 });
  const { helper } = engine();
  t.after(async () => { await helper.stop(); await sim.close(); });
  await helper.start();
  const result = await helper.request('probe', { host: '127.0.0.1', port: sim.port }, 30_000);
  assert.deepEqual(result.resources['/device/1/operational/state/vs/1'], TOP_STATE);
  // The main drum's own reading is unchanged.
  assert.equal(result.resources['/operational/state/vs/0'][`${V}state`], fixture('washer_topload').resources['/operational/state/vs/0'][`${V}state`]);
});

test('JavaScript engine: a washer without a second compartment is asked once in a session; an air conditioner never', async (t) => {
  const { sim: washer, di } = await appliance('washer_topload');
  const { sim: ac } = await appliance('ac_windfree');
  const { helper, events } = engine();
  t.after(async () => { await helper.stop(); await washer.close(); await ac.close(); });
  await helper.start();
  await helper.request('open', { key: di, host: '127.0.0.1', port: washer.port, expectedDi: di, pollInterval: 1, push: false });
  await waitFor(() => events.filter((e) => e.ev === 'state' && e.key === di).length >= 3, 30_000);
  assert.equal(washer.device1Reads, 1);
  assert.ok(!Object.keys(events.findLast((e) => e.ev === 'state').resources).some((h) => h.startsWith('/device/1')));
  await helper.request('probe', { host: '127.0.0.1', port: ac.port }, 30_000);
  assert.equal(ac.device1Reads ?? 0, 0);
});

test('JavaScript engine: a reading with a few bytes after it is read, as the Python helper reads it (issue #8)', async (t) => {
  const { sim, resources } = await appliance('ac_windfree', { trailing: [0x00, 0x00, 0xff] });
  const { helper } = engine();
  t.after(async () => { await helper.stop(); await sim.close(); });
  await helper.start();
  const result = await helper.request('probe', { host: '127.0.0.1', port: sim.port }, 30_000);
  assert.deepEqual(result.resources['/mode/vs/0'], resources['/mode/vs/0']);
});

test('JavaScript engine: a 2.05 without the reading, or one cut short, is asked for again (issue #9)', async (t) => {
  const { sim, resources } = await appliance('ac_windfree', { unreadable: ['empty', 'cut'] });
  const { helper } = engine();
  t.after(async () => { await helper.stop(); await sim.close(); });
  await helper.start();
  const result = await helper.request('probe', { host: '127.0.0.1', port: sim.port }, 30_000);
  assert.deepEqual(result.resources['/mode/vs/0'], resources['/mode/vs/0']);
  assert.deepEqual(sim.state.unreadable, [], 'both were answered, then the reading came');
});

test('JavaScript engine: three unreadable answers in a row are still an error', async (t) => {
  const { sim } = await appliance('ac_windfree', { unreadable: ['empty', 'empty', 'empty', 'empty'] });
  const { helper } = engine();
  t.after(async () => { await helper.stop(); await sim.close(); });
  await helper.start();
  await assert.rejects(helper.request('probe', { host: '127.0.0.1', port: sim.port }, 30_000), /2\.05 without a reading/);
});

test('JavaScript engine: a broken reading is still refused (CBOR cut short)', async () => {
  const { decodeCbor, encodeCbor } = require('../engine/vendor/ocf/cbor.js');
  const whole = encodeCbor({ a: 'On', b: [1, 2] });
  assert.deepEqual(decodeCbor(Buffer.concat([whole, Buffer.from([0x01])])), { a: 'On', b: [1, 2] });
  assert.throws(() => decodeCbor(whole.subarray(0, whole.length - 2)));
});

test('JavaScript engine: a different appliance at a known address is refused', async (t) => {
  const { sim } = await appliance('ac_windfree');
  const { helper, events } = engine();
  t.after(async () => { await helper.stop(); await sim.close(); });
  await helper.start();
  await helper.request('open', { key: 'k', host: '127.0.0.1', port: sim.port, expectedDi: 'someone-else', pollInterval: 2 });
  await waitFor(() => events.some((e) => e.ev === 'status' && e.online === false && e.error?.code === 'identity_mismatch'), 20_000);
});

test('engine choice: stable versions default to Python, the setting switches to JavaScript without touching Python', async () => {
  const { chosenEngine, DEFAULT_ENGINE, helperSpawn, JS_HELPER_SCRIPT } = await import('../src/runtime/engine.js');
  const { pluginPaths } = await import('../src/storage.js');
  const version = (await import('node:fs')).readFileSync(path.join(root, 'package.json'), 'utf8');
  assert.equal(DEFAULT_ENGINE, /"version": "[^"]*-(alpha|beta)/.test(version) ? 'javascript' : 'python');
  assert.equal(chosenEngine({ engine: 'javascript' }), 'javascript');
  assert.equal(chosenEngine({ engine: 'python' }), 'python');
  assert.equal(chosenEngine({ engine: 'nonsense' }), DEFAULT_ENGINE);
  const spawn = await helperSpawn(pluginPaths(tmpDir()), { engine: 'javascript' });
  assert.deepEqual([spawn.engine, spawn.command, spawn.args], ['javascript', process.execPath, [JS_HELPER_SCRIPT]]);
});

test('after a drop the wait between tries is capped for five minutes; an appliance never seen keeps the long steps', async () => {
  const { retryStep } = await import('../engine/bridge.mjs');
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((n) => retryStep(n)), [5, 10, 20, 40, 60, 60]);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((n) => retryStep(n, 60)), [5, 10, 10, 10, 10, 10]);
  assert.equal(retryStep(4, 299), 10);
  assert.equal(retryStep(4, 300), 60);
});

test('appliances starting together take turns for the handshake, two at a time', async () => {
  const { oneOfFewHandshakes } = await import('../engine/bridge.mjs');
  let running = 0; let most = 0;
  const work = () => oneOfFewHandshakes(async () => {
    running += 1; most = Math.max(most, running);
    await new Promise((r) => setTimeout(r, 30));
    running -= 1;
  });
  await Promise.all(Array.from({ length: 6 }, work));
  assert.equal(most, 2);
  assert.equal(running, 0);
});

test('JavaScript engine: it starts from a folder with a space in its name, and says it is ready', async (t) => {
  // The engine compares its own file with the one Node was started on. Read from the URL's path,
  // a space arrives as "%20" (and on Windows the path as "/C:/…"), the file is not found and the
  // engine exits with code 1 before it is ready.
  const home = path.join(tmpDir(), 'Home Bridge folder');
  fs.cpSync(path.join(root, 'engine'), path.join(home, 'engine'), { recursive: true });
  // The engine's packages are found from the copy the way they are from the plugin's own folder.
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(home, 'node_modules'), 'junction');
  const lines = [];
  const child = spawn(process.execPath, [path.join(home, 'engine', 'bridge.mjs')],
    { env: { ...process.env, SAMSUNG_LOCAL_CRED_DIR: tmpDir(), SAMSUNG_LOCAL_NO_FIXED_PORT: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  let errors = '';
  child.stderr.on('data', (c) => { errors += c; });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve({ exited: code })));
  const ready = new Promise((resolve) => {
    let buffer = '';
    child.stdout.on('data', (c) => {
      buffer += c;
      for (const line of buffer.split('\n').slice(0, -1)) {
        lines.push(line);
        try { if (JSON.parse(line).ev === 'ready') { resolve({ ready: JSON.parse(line) }); } } catch { /* not a message */ }
      }
      buffer = buffer.slice(buffer.lastIndexOf('\n') + 1);
    });
  });
  const first = await Promise.race([ready, exited, new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 15_000))]);
  assert.ok(first.ready, `the engine did not say it is ready: ${JSON.stringify(first)} ${errors.slice(0, 300)}`);
  assert.match(first.ready.helper, /^js-/);
});
