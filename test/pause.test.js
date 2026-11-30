// Short pauses are not shown; a long silence is said once, and the return once, with how long.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { awayText, DeviceLink } from '../src/deviceLink.js';
import { DropLog } from '../src/dropLog.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Helper extends EventEmitter {
  constructor() {
    super();
    this.running = true;
    this.writes = [];
  }

  request(op, params) {
    if (op === 'write') {
      this.writes.push({ at: Date.now(), path: params.path });
      return Promise.resolve({ accepted: true, code: '2.04' });
    }
    return Promise.resolve({});
  }
}

const KEY = 'ac';
const stalled = { code: 'timeout', stage: 'reading', stalled: true, message: 'no answer to a reading; still trying' };

function setup(t, timing = { graceMs: 120, waitMs: 80 }, extra = {}) {
  const before = DeviceLink.pauseTiming;
  DeviceLink.pauseTiming = timing;
  t.after(() => { DeviceLink.pauseTiming = before; });
  const helper = new Helper();
  const link = new DeviceLink({ helper, key: KEY, host: 'h', ...extra, log: { info() {}, warn() {}, debug() {} } });
  const seen = [];
  const pauses = [];
  link.on('availability', (online, error) => seen.push([online, error?.code ?? null]));
  link.on('pause', (ms) => pauses.push(ms));
  const state = () => helper.emit('state', { key: KEY, resources: { '/power/vs/0': {} } });
  const status = (msg) => helper.emit('status', { key: KEY, ...msg });
  t.after(() => link.close());
  return { helper, link, seen, pauses, state, status };
}

test('a short pause is not shown and is counted', async (t) => {
  const { seen, pauses, state, status } = setup(t);
  state();
  status({ online: false, error: stalled });
  await sleep(40);
  state();
  await sleep(150);
  assert.deepEqual(seen, [[true, null]], 'no "No Response" for a pause the grace covers');
  assert.equal(pauses.length, 1);
});

test('a silence longer than the grace is shown once, and the return once with how long', async (t) => {
  const { link, seen, pauses, state, status } = setup(t);
  state();
  status({ online: false, error: stalled });
  await sleep(160);
  // The engine goes on trying and gives other reasons: nothing more is said.
  status({ online: false, error: { code: 'timeout', stage: 'session', message: 'x' } });
  status({ online: false, error: { code: 'connection', stage: 'session', message: 'y' } });
  assert.deepEqual(seen, [[true, null], [false, 'timeout']]);
  assert.equal(link.lastError.code, 'connection', 'the latest reason is kept for the settings');
  state();
  assert.deepEqual(seen, [[true, null], [false, 'timeout'], [true, null]]);
  assert.ok(link.awayMs >= 150, 'counted from the first silence, not from when it was shown');
  assert.equal(pauses.length, 0);
});

test('an appliance that never connected says so once, then once when it does', async (t) => {
  const { link, seen, state, status } = setup(t);
  status({ online: false, error: { code: 'timeout', stage: 'session', message: 'x' } });
  status({ online: false, error: { code: 'connection', stage: 'session', message: 'y' } });
  state();
  assert.deepEqual(seen, [[false, 'timeout'], [true, null]]);
  assert.equal(link.awayMs, null, 'it was never away: the line says connected');
});

test('a link given its own grace (a washer) waits longer before showing a pause', async (t) => {
  const { seen, pauses, state, status } = setup(t, { graceMs: 60, waitMs: 40 }, { graceMs: 200 });
  state();
  status({ online: false, error: stalled });
  await sleep(120); // past the general grace, within its own
  assert.deepEqual(seen, [[true, null]]);
  state();
  assert.equal(pauses.length, 1);
  status({ online: false, error: stalled });
  await sleep(240);
  assert.deepEqual(seen, [[true, null], [false, 'timeout']], 'shown once its own grace has passed');
});

test('a command during a short pause waits and is sent once it answers', async (t) => {
  const { helper, link, state, status } = setup(t, { graceMs: 400, waitMs: 300 });
  state();
  status({ online: false, error: stalled });
  const sent = link.send([{ path: ['power', 'vs', '0'], body: {} }]);
  await sleep(50);
  assert.equal(helper.writes.length, 0, 'held while the appliance is silent');
  state();
  await sent;
  assert.equal(helper.writes.length, 1);
});

test('a command during a pause that does not end in time is refused', async (t) => {
  const { helper, link, state, status } = setup(t, { graceMs: 400, waitMs: 60 });
  state();
  status({ online: false, error: stalled });
  await assert.rejects(link.send([{ path: ['power', 'vs', '0'], body: {} }]), (err) => err.code === 'offline');
  assert.equal(helper.writes.length, 0);
});

test('the helper stopping is shown at once, without the grace', async (t) => {
  const { helper, seen, state, status } = setup(t);
  state();
  status({ online: false, error: stalled });
  helper.emit('down');
  assert.deepEqual(seen, [[true, null], [false, 'helper_down']]);
});

test('the daily line counts the short pauses', () => {
  let now = 0;
  const log = new DropLog({ now: () => now, periodMs: 1000 });
  log.note('AC', true);
  log.pause('AC', 3000);
  log.pause('AC', 7000);
  now = 1000;
  const [line] = log.report();
  assert.match(line, /no connection losses; short pauses not shown in Apple Home: 2 .*longest went on 7s/);
});

test('away time reads in seconds, minutes or hours', () => {
  assert.equal(awayText(null), '');
  assert.equal(awayText(4200), '4s');
  assert.equal(awayText(130_000), '2m 10s');
  assert.equal(awayText(3_720_000), '1h 2m');
});

test('a command overtaken while it waits its turn is dropped; the one before and the last are sent', async (t) => {
  const { helper, link, state } = setup(t);
  state();
  const slow = helper.request.bind(helper);
  helper.request = async (op, params) => { await sleep(40); return slow(op, params); };
  let newest = 'high';
  const write = (speed) => link.send([{ path: ['fan', speed], body: {} }], { stale: () => newest !== speed });
  newest = 'low';
  const first = write('low');
  await sleep(10); // 'low' is now with the appliance
  newest = 'medium';
  const second = write('medium');
  newest = 'high';
  const third = write('high');
  // 'low' was already on its way when 'medium' was asked, so it goes; 'medium' waited and was overtaken.
  assert.deepEqual((await Promise.all([first, second, third])).map((r) => (r === 'stale' ? r : typeof r)), ['object', 'stale', 'object']);
  assert.deepEqual(helper.writes.map((w) => w.path[1]), ['low', 'high']);
});

test('a command with nothing newer is sent as before', async (t) => {
  const { helper, link, state } = setup(t);
  state();
  assert.notEqual(await link.send([{ path: ['fan', 'low'], body: {} }], { stale: () => false }), 'stale');
  assert.equal(helper.writes.length, 1);
});

test('a 4.00 answer with no reading after it is not sent again: one beep, not two', async (t) => {
  const before = DeviceLink.refusedTiming;
  DeviceLink.refusedTiming = { freshAfterMs: 0, giveUpMs: 100, longestMs: 100 };
  t.after(() => { DeviceLink.refusedTiming = before; });
  const { helper, link, state } = setup(t);
  state();
  helper.request = (op, params) => {
    if (op === 'write') {
      helper.writes.push({ at: Date.now(), path: params.path });
      return Promise.resolve({ accepted: false, code: '4.00' });
    }
    return Promise.resolve({});
  };
  const unread = [];
  link.on('unread', (path) => unread.push(path));
  await link.send([{ path: ['power', 'vs', '0'], body: { 'x.com.samsung.da.power': 'On' } }]);
  assert.equal(helper.writes.length, 1);
  assert.deepEqual(unread, ['power/vs/0']);
});

test('a 4.00 answer whose reading shows the command missing is sent once more', async (t) => {
  const before = DeviceLink.refusedTiming;
  DeviceLink.refusedTiming = { freshAfterMs: 0, giveUpMs: 500, longestMs: 500 };
  t.after(() => { DeviceLink.refusedTiming = before; });
  const { helper, link, state } = setup(t);
  state();
  let first = true;
  helper.request = (op, params) => {
    if (op === 'write') {
      helper.writes.push({ at: Date.now(), path: params.path });
      if (first) {
        first = false;
        setTimeout(state, 30); // a reading after the write, without the change
        return Promise.resolve({ accepted: false, code: '4.00' });
      }
      return Promise.resolve({ accepted: true, code: '2.04' });
    }
    return Promise.resolve({});
  };
  await link.send([{ path: ['power', 'vs', '0'], body: { 'x.com.samsung.da.power': 'On' } }]);
  assert.equal(helper.writes.length, 2);
});

test('after a 4.00 answer, a newer command waiting ends the wait: it goes at once, the first is not sent again', async (t) => {
  const before = DeviceLink.refusedTiming;
  DeviceLink.refusedTiming = { freshAfterMs: 0, giveUpMs: 5000, longestMs: 5000 };
  t.after(() => { DeviceLink.refusedTiming = before; });
  const { helper, link, state } = setup(t);
  state();
  let first = true;
  helper.request = (op, params) => {
    if (op === 'write') {
      helper.writes.push({ at: Date.now(), path: params.path });
      if (first) { first = false; return Promise.resolve({ accepted: false, code: '4.00' }); }
      return Promise.resolve({ accepted: true, code: '2.04' });
    }
    return Promise.resolve({});
  };
  const unread = [];
  link.on('unread', (path, overtaken) => unread.push([path, overtaken]));
  const started = Date.now();
  const a = link.send([{ path: ['power', 'vs', '0'], body: { p: 'On' } }]);
  await sleep(20);
  const b = link.send([{ path: ['temperatures', 'vs', '0'], body: { t: '22' } }]);
  await Promise.all([a, b]);
  assert.ok(Date.now() - started < 1000, 'the second command was not held for the whole wait');
  assert.deepEqual(helper.writes.map((w) => w.path[0]), ['power', 'temperatures']);
  assert.deepEqual(unread, [['power/vs/0', true]]);
});

test('a sent command says how long it waited its turn and how long the appliance took to answer', async (t) => {
  const { helper, link, state } = setup(t);
  state();
  const plain = helper.request.bind(helper);
  helper.request = async (op, params) => { await sleep(60); return plain(op, params); };
  const a = link.send([{ path: ['fan'], body: {} }]);
  const b = link.send([{ path: ['fan2'], body: {} }]);
  const [ra, rb] = await Promise.all([a, b]);
  assert.ok(ra.waitMs < 30 && ra.answerMs >= 50, JSON.stringify(ra));
  assert.ok(rb.waitMs >= 50 && rb.answerMs >= 50, JSON.stringify(rb));
});
