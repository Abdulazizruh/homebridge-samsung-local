import assert from 'node:assert/strict';
import test from 'node:test';
import { DropLog } from '../src/dropLog.js';

const H = 3_600_000;

test('daily stability line: counts losses and the longest gap, never the start-up', () => {
  let now = 0;
  const log = new DropLog({ now: () => now });
  for (const name of ['AC', 'Washer', 'Never']) { log.expect(name); }
  log.note('AC', false); // not yet connected at start-up: not a loss
  log.note('AC', true);
  log.note('Washer', true);
  now = 60_000; log.note('Washer', false); log.note('Washer', false);
  now = 218_000; log.note('Washer', true);
  now = 300_000; log.note('Washer', false);
  now = 320_000; log.note('Washer', true);
  log.note('Never', false);
  assert.equal(log.due(), false);
  now = 24 * H;
  assert.equal(log.due(), true);
  assert.deepEqual(log.report(), [
    '[AC] last 24 hours: no connection losses.',
    '[Washer] last 24 hours: 2 new connection losses, longest gap 2m 38s.',
    '[Never] last 24 hours: did not connect during the period.',
  ]);
});

test('daily stability line: a loss running across two periods is counted once', () => {
  let now = 0;
  const log = new DropLog({ now: () => now });
  log.note('AC', true);
  now = 23 * H; log.note('AC', false);
  now = 24 * H;
  assert.deepEqual(log.report(), ['[AC] last 24 hours: 1 new connection loss, longest gap 1h 0m (still not reachable).']);
  now = 26 * H; log.note('AC', true);
  now = 48 * H;
  assert.deepEqual(log.report(), ['[AC] last 24 hours: 0 new connection losses, longest gap 2h 0m (one loss continued from the period before and is not counted again).']);
  now = 72 * H;
  assert.deepEqual(log.report(), ['[AC] last 24 hours: no connection losses.']);
});

test('daily stability line: figures survive a restart of the bridge, and the restart is not a loss', () => {
  let now = 0;
  let disk = null;
  const io = { now: () => now, load: () => structuredClone(disk), save: (state) => { disk = structuredClone(state); } };
  const first = new DropLog(io);
  first.note('AC', true);
  now = 2 * H; first.note('AC', false);
  now = 2 * H + 90_000; first.note('AC', true);
  // The plugin is updated after 23 hours: a new process starts.
  now = 23 * H;
  const second = new DropLog(io);
  second.note('AC', false); // helper not up yet
  second.note('AC', true);
  assert.equal(second.due(), false);
  now = 24 * H;
  assert.equal(second.due(), true);
  assert.deepEqual(second.report(), ['[AC] last 24 hours: 1 new connection loss, longest gap 1m 30s.']);
});

test('the figures keep seven days, with commands answered and missed, for the stability report', async () => {
  const { DropLog } = await import('../src/dropLog.js');
  let now = 0;
  const log = new DropLog({ now: () => now, periodMs: 1000 });
  for (let day = 0; day < 9; day += 1) {
    log.expect('A');
    log.note('A', true);
    log.answered('A', 500 + day * 100);
    log.answered('A', 2500);
    log.command('A', 'not-applied');
    now += 1000;
    const [line] = log.report();
    if (day === 8) {
      assert.match(line, /commands answered: 2, on average in 1\.9 s, the slowest 2\.5 s \(1 took 2 s or more\); accepted but not carried out: 1\./);
    }
  }
  log.answered('A', 400);
  const { days } = log.snapshot();
  assert.equal(days.length, 8, 'seven days kept and the day so far');
  assert.equal(days.at(-1).partial, true);
  assert.equal(days.at(-1).devices.A.commands, 1);
  assert.equal(days[0].devices.A.commands, 2);
  assert.equal(days[0].devices.A.notApplied, 1);
});

test('iPhone remote figures: openings by how they went, the waits and the first press, kept by day and in the daily line', () => {
  let now = 0;
  let saved = null;
  const log = new DropLog({ now: () => now, save: (s) => { saved = JSON.parse(JSON.stringify(s)); }, periodMs: 1000 });
  log.remoteOpened('Bed TV', { how: 'first', feltMs: 400, readyMs: 300 });
  log.remoteOpened('Bed TV', { how: 'waited', feltMs: 2400, readyMs: 400 });
  log.remoteOpened('Bed TV', { how: 'again', feltMs: 6000, readyMs: 500 });
  log.remoteOpened('Bed TV', { how: 'first', feltMs: null, readyMs: null }); // opened again on a kept connection
  log.remoteOpened('Bed TV', { how: 'nonsense', feltMs: 1 });
  log.remoteKey('Bed TV', { ms: 200, reached: true });
  log.remoteKey('Bed TV', { ms: 600, reached: true });
  log.remoteKey('Bed TV', { ms: 900, reached: false });
  log.remoteUnopened('Bed TV');
  assert.equal(log.snapshot().days.at(-1).remotes['Bed TV'].unopened, 1);
  const r = log.snapshot().days.at(-1).remotes['Bed TV'];
  assert.deepEqual([r.opens, r.first, r.waited, r.again, r.timed], [4, 2, 1, 1, 3]);
  assert.equal(r.feltSumMs, 8800);
  assert.equal(r.feltMaxMs, 6000);
  assert.deepEqual([r.keys, r.keySumMs, r.keyMaxMs, r.keysMissed], [2, 800, 600, 1]);
  assert.ok(saved.remotes['Bed TV'], 'kept on disk');
  now = 1000;
  const lines = log.report();
  const line = lines.find((l) => l.startsWith('[Bed TV]'));
  assert.match(line, /iPhone remote opened 4 times: 2 at the first choice, 1 after a short wait, 1 after the phone left and came back/);
  assert.match(line, /from the first connection to ready 2\.9s on average, the slowest 6\.0s \(the plugin's part 0\.4s\)/);
  assert.match(line, /first press reached the TV in 0\.4s on average, the slowest 0\.6s; 1 did not reach it/);
  assert.equal(log.snapshot().days.at(-2).remotes['Bed TV'].opens, 4, 'the day goes into the history');
  assert.equal(log.snapshot().days.at(-1).remotes['Bed TV'], undefined, 'and a new day starts empty');
  log.remoteOpened('Old TV', { how: 'first', feltMs: 100, readyMs: 100 });
  log.keepOnly(['Bed TV']);
  assert.equal(log.snapshot().days.at(-1).remotes['Old TV'], undefined, 'a TV no longer set up is forgotten');
});

test('the bridge itself: its starts and whether Matter was on, kept by day and said in the daily line', () => {
  let now = 0;
  let stored = null;
  const make = () => new DropLog({ now: () => now, load: () => stored, save: (s) => { stored = JSON.parse(JSON.stringify(s)); } });
  let log = make();
  log.started({ matter: false });
  log = make(); // the bridge restarted, now with Matter on and nothing shown through it
  log.started({ matter: true, shown: 0 });
  log = make();
  log.started({ matter: true, shown: 0 });
  assert.deepEqual(log.snapshot().days.at(-1).bridge, { starts: 3, matterStarts: 2, matter: true, shown: 0 });
  now = 24 * H;
  assert.deepEqual(log.report(), ['bridge: last 24 hours: started 3 times; Matter for this bridge: on, with no appliance shown through it (on at 2 of the 3 starts).']);
  // The day goes into the history; the bridge still running is not a start of the new day.
  assert.deepEqual(log.snapshot().days[0].bridge, { starts: 3, matterStarts: 2, matter: true, shown: 0 });
  assert.deepEqual(log.snapshot().days.at(-1).bridge, { starts: 0, matterStarts: 0, matter: true, shown: 0 });
  now = 48 * H;
  assert.deepEqual(log.report(), ['bridge: last 24 hours: not restarted; Matter for this bridge: on, with no appliance shown through it.']);
  log = make();
  log.started({ matter: true, shown: 5 });
  now = 72 * H;
  assert.deepEqual(log.report(), ['bridge: last 24 hours: started 1 time; Matter for this bridge: on, 5 appliances shown through it.']);
  log = make();
  log.started({ matter: false, shown: 5 });
  now = 96 * H;
  assert.deepEqual(log.report(), ['bridge: last 24 hours: started 1 time; Matter for this bridge: off.']);
});

test('figures from before the bridge was counted give no bridge line', () => {
  let now = 0;
  const log = new DropLog({ now: () => now });
  log.expect('AC'); log.note('AC', true);
  now = 24 * H;
  assert.deepEqual(log.report(), ['[AC] last 24 hours: no connection losses.']);
  assert.equal(log.snapshot().days[0].bridge, undefined);
});

test('a choice made while the bridge runs changes how many appliances the day says are shown through Matter', () => {
  let now = 0;
  const log = new DropLog({ now: () => now });
  log.started({ matter: true, shown: 0 });
  log.shown(2);
  assert.equal(log.snapshot().days.at(-1).bridge.shown, 2);
  now = 24 * H;
  assert.deepEqual(log.report(), ['bridge: last 24 hours: started 1 time; Matter for this bridge: on, 2 appliances shown through it.']);
  // With Matter off for the bridge there is nothing to count.
  const off = new DropLog({ now: () => now });
  off.started({ matter: false });
  off.shown(3);
  assert.equal(off.snapshot().days.at(-1).bridge.shown, 0);
});
