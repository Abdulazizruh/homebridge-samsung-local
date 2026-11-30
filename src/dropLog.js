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
    return { days: [...(this.#state.history ?? []), { start: this.#state.periodStart, end: now, devices: today, partial: true }] };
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
    this.#state.history = [...(this.#state.history ?? []), { start: this.#state.periodStart, end: now, devices: day }].slice(-HISTORY_DAYS);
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
    this.#state.periodStart = now;
    this.#save(this.#state);
    return lines;
  }

  /** Forget appliances that are no longer configured. */
  keepOnly(names) {
    for (const name of Object.keys(this.#state.devices)) {
      if (!names.includes(name)) {
        delete this.#state.devices[name];
      }
    }
  }
}

function span(ms) {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}
