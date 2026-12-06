/**
 * Counts connection losses per appliance so stability can be judged from one
 * log line per appliance a day: how many times the link was lost and the
 * longest gap.
 *
 * - The figures are kept on disk, so an update or restart of the bridge does
 *   not throw away the day measured so far. The restart itself is never
 *   counted as a loss, and the time the bridge was down is not measured.
 * - A loss that continues from one period into the next is counted once, in
 *   the period it began; the next report names it as continuing.
 * - An appliance that never connected during the period is reported as such.
 */
const PERIOD_MS = 24 * 60 * 60 * 1000;
/** Days kept for the stability report in the settings. */
export const HISTORY_DAYS = 7;
/** A command answered in this much or more counts as slow in the figures. */
export const SLOW_MS = 2000;

export class DropLog {
  #now;
  #save;
  #state;
  #up = new Map(); // name -> connected in this run of the bridge
  #since = new Map(); // name -> when the loss still open began (this run)
  #carried = new Set(); // names whose open loss began in an earlier period

  constructor({ now = Date.now, load = () => null, save = () => {}, periodMs = PERIOD_MS } = {}) {
    this.#now = now;
    this.#save = save;
    this.periodMs = periodMs;
    const stored = load();
    this.#state = stored && Number.isFinite(stored.periodStart) && stored.devices && typeof stored.devices === 'object'
      ? stored : { periodStart: now(), devices: {} };
  }

  #entry(name) {
    return (this.#state.devices[name] ??= { connected: false, drops: 0, longestMs: 0 });
  }

  /** Name an appliance that is expected to connect, so its absence shows. */
  expect(name) {
    this.#entry(name);
  }

  /** Record a change of availability for one appliance. */
  note(name, online) {
    const entry = this.#entry(name);
    if (online) {
      if (this.#since.has(name)) {
        entry.longestMs = Math.max(entry.longestMs, this.#now() - Math.max(this.#since.get(name), this.#state.periodStart));
        this.#since.delete(name);
      }
      entry.connected = true;
      this.#up.set(name, true);
    } else if (this.#up.get(name) && !this.#since.has(name)) {
      this.#since.set(name, this.#now());
      entry.drops += 1;
    } else {
      return;
    }
    this.#save(this.#state);
  }

  /**
   * Record a power command that did not go through the first time and was sent once more:
   * 'retried-ok' when the second try worked, 'not-carried' when it did not. Nobody has to
   * report it: the daily line says it.
   */
  command(name, outcome) {
    const entry = this.#entry(name);
    if (outcome === 'retried-ok') {
      entry.retriedOk = (entry.retriedOk ?? 0) + 1;
    } else if (outcome === 'not-carried') {
      entry.notCarried = (entry.notCarried ?? 0) + 1;
    } else if (outcome === 'not-applied') {
      // Accepted by the appliance, and its readings never showed it.
      entry.notApplied = (entry.notApplied ?? 0) + 1;
    } else {
      return;
    }
    this.#save(this.#state);
  }

  /** A command the appliance answered, and how long its answer took. */
  answered(name, ms) {
    if (!Number.isFinite(ms)) {
      return;
    }
    const entry = this.#entry(name);
    entry.commands = (entry.commands ?? 0) + 1;
    entry.answerSumMs = (entry.answerSumMs ?? 0) + ms;
    entry.answerMaxMs = Math.max(entry.answerMaxMs ?? 0, ms);
    entry.slow = (entry.slow ?? 0) + (ms >= SLOW_MS ? 1 : 0);
    this.#save(this.#state);
  }

  /**
   * The figures for the stability report: each day kept (up to HISTORY_DAYS) and the day so far,
   * by appliance name. The names stay on this side: the report replaces them.
   */
  snapshot() {
    const now = this.#now();
    const today = {};
    for (const [name, entry] of Object.entries(this.#state.devices)) {
      const open = this.#since.has(name);
      today[name] = { ...entry, longestMs: Math.max(entry.longestMs, open ? now - Math.max(this.#since.get(name), this.#state.periodStart) : 0), open };
    }
    return { days: [...(this.#state.history ?? []), { start: this.#state.periodStart, end: now, devices: today, remotes: { ...(this.#state.remotes ?? {}) }, ...(this.#state.bridge ? { bridge: { ...this.#state.bridge } } : {}), partial: true }] };
  }

  /**
   * The iPhone remote of a TV opened: 'first' at the first choice, 'waited' after a short wait, 'again'
   * once the TV was chosen again; the time its owner waited and the plugin's part (null when not seen).
   */
  remoteOpened(name, { how, feltMs, readyMs } = {}) {
    if (!['first', 'waited', 'again'].includes(how)) {
      return;
    }
    const r = this.#remote(name);
    r.opens += 1;
    r[how] += 1;
    if (Number.isFinite(feltMs)) {
      r.timed += 1;
      r.feltSumMs += feltMs;
      r.feltMaxMs = Math.max(r.feltMaxMs, feltMs);
      r.readySumMs += Number.isFinite(readyMs) ? readyMs : feltMs;
    }
    this.#save(this.#state);
  }

  /** An attempt that ended without the remote opening (some are the phone's own background connections). */
  remoteUnopened(name) {
    const r = this.#remote(name);
    r.unopened = (r.unopened ?? 0) + 1;
    this.#save(this.#state);
  }

  /** The first button pressed on an open iPhone remote: how long until the TV took it, or that it did not. */
  remoteKey(name, { ms, reached } = {}) {
    if (!Number.isFinite(ms)) {
      return;
    }
    const r = this.#remote(name);
    if (reached) {
      r.keys += 1;
      r.keySumMs += ms;
      r.keyMaxMs = Math.max(r.keyMaxMs, ms);
    } else {
      r.keysMissed += 1;
    }
    this.#save(this.#state);
  }

  #remote(name) {
    const remotes = (this.#state.remotes ??= {});
    return (remotes[name] ??= {
      opens: 0, first: 0, waited: 0, again: 0, timed: 0, feltSumMs: 0, feltMaxMs: 0, readySumMs: 0,
      keys: 0, keySumMs: 0, keyMaxMs: 0, keysMissed: 0,
    });
  }

  /** Record a short pause: the appliance stopped answering and came back before it was shown. */
  pause(name, ms) {
    const entry = this.#entry(name);
    entry.pauses = (entry.pauses ?? 0) + 1;
    entry.longestPauseMs = Math.max(entry.longestPauseMs ?? 0, ms);
    this.#save(this.#state);
  }

  /** True once a full period has passed since the last report. */
  due() {
    return this.#now() - this.#state.periodStart >= this.periodMs;
  }

  /** One line per appliance for the period, then a new period starts. */
  report() {
    const now = this.#now();
    const hours = Math.max(1, Math.round((now - this.#state.periodStart) / 3_600_000));
    const period = `last ${hours} ${hours === 1 ? 'hour' : 'hours'}`;
    const lines = [];
    // The day as measured goes into the history before it starts again (see snapshot()).
    const day = {};
    for (const [name, entry] of Object.entries(this.#state.devices)) {
      const open = this.#since.has(name);
      day[name] = { ...entry, longestMs: Math.max(entry.longestMs, open ? now - Math.max(this.#since.get(name), this.#state.periodStart) : 0), open };
    }
    this.#state.history = [...(this.#state.history ?? []), { start: this.#state.periodStart, end: now, devices: day, remotes: { ...(this.#state.remotes ?? {}) }, ...(this.#state.bridge ? { bridge: { ...this.#state.bridge } } : {}) }].slice(-HISTORY_DAYS);
    for (const [name, entry] of Object.entries(this.#state.devices)) {
      const open = this.#since.has(name);
      const carried = this.#carried.has(name);
      const longest = Math.max(entry.longestMs, open ? now - Math.max(this.#since.get(name), this.#state.periodStart) : 0);
      const notes = [
        carried ? 'one loss continued from the period before and is not counted again' : null,
        open ? 'still not reachable' : null,
      ].filter(Boolean);
      const tail = notes.length ? ` (${notes.join('; ')})` : '';
      const ok = entry.retriedOk ?? 0;
      const failed = entry.notCarried ?? 0;
      const commands = ok + failed === 0 ? ''
        : `; power ${ok + failed === 1 ? 'command' : 'commands'} that did not go through the first time: ${ok + failed}`
          + ` (${[ok ? `${ok} worked when sent again` : '', failed ? `${failed} did not` : ''].filter(Boolean).join(', ')})`;
      const paused = entry.pauses ?? 0;
      const pauses = paused === 0 ? ''
        : `; short ${paused === 1 ? 'pause' : 'pauses'} not shown in Apple Home: ${paused} (each answered again before it was shown as not responding${entry.longestPauseMs ? `; the longest went on ${span(entry.longestPauseMs)} after the first unanswered reading` : ''})`;
      const sent = entry.commands ?? 0;
      const answers = sent === 0 ? ''
        : `; commands answered: ${sent}, on average in ${(entry.answerSumMs / sent / 1000).toFixed(1)} s, the slowest ${(entry.answerMaxMs / 1000).toFixed(1)} s${entry.slow ? ` (${entry.slow} took 2 s or more)` : ''}`;
      const missed = entry.notApplied ? `; accepted but not carried out: ${entry.notApplied}` : '';
      const extra = commands + pauses + answers + missed;
      if (!entry.connected && !open) {
        lines.push(`[${name}] ${period}: did not connect during the period${extra}.`);
      } else if (entry.drops === 0 && !open && !carried) {
        lines.push(`[${name}] ${period}: no connection losses${extra}.`);
      } else {
        const count = `${entry.drops} new connection ${entry.drops === 1 ? 'loss' : 'losses'}`;
        lines.push(`[${name}] ${period}: ${count}${longest ? `, longest gap ${span(longest)}` : ''}${tail}${extra}.`);
      }
      if (open) {
        this.#carried.add(name);
      } else {
        this.#carried.delete(name);
      }
      this.#state.devices[name] = { connected: Boolean(this.#up.get(name)) && !open, drops: 0, longestMs: 0 };
    }
    for (const [name, r] of Object.entries(this.#state.remotes ?? {})) {
      if (r.opens || r.keys || r.keysMissed || r.unopened) {
        lines.push(`[${name}] ${period}: ${remoteLine(r)}.`);
      }
    }
    if (this.#state.bridge) {
      lines.push(`bridge: ${period}: ${bridgeLine(this.#state.bridge)}.`);
      // The bridge running now goes on into the new period without counting as a start of it.
      this.#state.bridge = { starts: 0, matterStarts: 0, matter: this.#state.bridge.matter, shown: this.#state.bridge.shown };
    }
    this.#state.remotes = {};
    this.#state.periodStart = now;
    this.#save(this.#state);
    return lines;
  }

  /**
   * The bridge started: counted for the period, with whether Matter is on for this bridge and how
   * many appliances are shown through it, so a day with Matter and a day without can be compared.
   */
  started({ matter = false, shown = 0 } = {}) {
    const b = this.#state.bridge ?? { starts: 0, matterStarts: 0 };
    this.#state.bridge = { starts: (b.starts ?? 0) + 1, matterStarts: (b.matterStarts ?? 0) + (matter ? 1 : 0), matter: Boolean(matter), shown: matter ? shown : 0 };
    this.#save(this.#state);
  }

  /** How many appliances are shown through Matter changed while the bridge runs. */
  shown(count) {
    const b = this.#state.bridge;
    if (b?.matter && b.shown !== count) {
      b.shown = count;
      this.#save(this.#state);
    }
  }

  /** Forget appliances that are no longer configured. */
  keepOnly(names) {
    for (const name of Object.keys(this.#state.devices)) {
      if (!names.includes(name)) {
        delete this.#state.devices[name];
      }
    }
    for (const name of Object.keys(this.#state.remotes ?? {})) {
      if (!names.includes(name)) {
        delete this.#state.remotes[name];
      }
    }
  }
}

function span(ms) {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

/** The bridge over a period, in words: its starts, and whether Matter was on for it. */
export function bridgeLine(b) {
  const starts = b.starts ?? 0;
  const withMatter = b.matterStarts ?? 0;
  const started = starts === 0 ? 'not restarted' : `started ${starts} ${starts === 1 ? 'time' : 'times'}`;
  const now = b.matter
    ? `on${b.shown ? `, ${b.shown} ${b.shown === 1 ? 'appliance' : 'appliances'} shown through it` : ', with no appliance shown through it'}`
    : 'off';
  const mixed = withMatter > 0 && withMatter < starts ? ` (on at ${withMatter} of the ${starts} starts)` : '';
  return `${started}; Matter for this bridge: ${now}${mixed}`;
}

/** One sentence on a TV's iPhone remote over a period: how it opened, how long its owner waited, the first press. */
export function remoteLine(r) {
  const s1 = (ms) => `${(ms / 1000).toFixed(1)}s`;
  const parts = [`iPhone remote opened ${r.opens} ${r.opens === 1 ? 'time' : 'times'}`
    + (r.opens ? `: ${r.first} at the first choice, ${r.waited} after a short wait, ${r.again} after the phone left and came back (taken as the TV chosen again)` : '')];
  if (r.unopened) {
    parts.push(`${r.unopened} ${r.unopened === 1 ? 'attempt' : 'attempts'} did not open it (the phone's own background connections included)`);
  }
  if (r.timed) {
    parts.push(`from the first connection to ready ${s1(r.feltSumMs / r.timed)} on average, the slowest ${s1(r.feltMaxMs)} (the plugin's part ${s1(r.readySumMs / r.timed)})`);
  }
  if (r.keys || r.keysMissed) {
    parts.push(`first press reached the TV ${r.keys ? `in ${s1(r.keySumMs / r.keys)} on average, the slowest ${s1(r.keyMaxMs)}` : 'never'}${r.keysMissed ? `; ${r.keysMissed} did not reach it` : ''}`);
  }
  return parts.join('; ');
}
