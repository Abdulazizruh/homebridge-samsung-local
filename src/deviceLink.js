import { EventEmitter } from 'node:events';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const RETRY_REFUSED_MS = 600;

/** Has the appliance's state taken what this write asked for? Unknown shapes count as "no". */
export function writeApplied(resources, write) {
  const rep = resources?.[`/${write.path.join('/')}`];
  const body = write.body;
  if (!rep || typeof rep !== 'object' || !body || typeof body !== 'object') {
    return false;
  }
  const keys = Object.keys(body);
  return keys.length > 0 && keys.every((k) => {
    const want = body[k];
    const have = rep[k];
    if (have === undefined || have === null) {
      return false;
    }
    if (Array.isArray(want)) {
      return Array.isArray(have) && want.every((x) => have.some((y) => String(y) === String(x)));
    }
    if (typeof want === 'object' && want !== null) {
      return JSON.stringify(want) === JSON.stringify(have);
    }
    return String(have) === String(want);
  });
}

/** Raised when a command could not be delivered or was refused. */
export class CommandError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * One appliance as the rest of the plugin sees it: latest resources, whether
 * it is reachable, and an ordered command queue. Knows nothing about HomeKit
 * or about what the resources mean.
 *
 * Events: 'update' (resources), 'availability' (online, error?)
 */
export class DeviceLink extends EventEmitter {
  /** Both engines read the appliance 4 s after a write; that reading is the one waited for. */
  static refusedTiming = { freshAfterMs: 3800, giveUpMs: 7000, longestMs: 15000 };

  /**
   * A short pause is not shown. Seen on real units: several appliances stop answering for a few
   * seconds every five minutes, on the clock, and answer again by themselves. The engine says
   * "stalled" after one reading had no answer for 10 s; only when the silence goes on for this much
   * longer (about 40 s in all) is the appliance shown as not responding. Commands sent meanwhile
   * wait for it, for at most waitMs. 1.12.1: 30 s, was 20 s. A day of figures after the scan was
   * fixed (1.10.1) showed most losses of the air conditioners lasting 22 to 40 s in all, each shown
   * for a few seconds only, and the real ones lasting minutes: the shorter ones are now not shown.
   */
  static pauseTiming = { graceMs: 30_000, waitMs: 10_000 };

  /**
   * A washer or dryer is given longer: what matters there is its state (running, done, still full),
   * and a minute of silence costs nothing; seen on real units, its pauses run a little longer.
   */
  static laundryGraceMs = 30_000;

  constructor({ helper, key, host, port = null, mac = null, expectedDi = null, pollInterval = 5, push = true, follow = true, caps = null, graceMs = null, log }) {
    super();
    this.graceMs = graceMs; // how long a pause may last before it is shown; null: pauseTiming.graceMs
    this.caps = caps; // an older air conditioner (TCP 8888): what the owner said it supports
    this.follow = follow;
    this.helper = null;
    this.key = key;
    this.host = host;
    this.port = port;
    this.mac = mac;
    this.expectedDi = expectedDi;
    this.pollInterval = pollInterval;
    this.push = push;
    this.log = log;
    this.resources = null;
    this.identity = null;
    this.online = false;
    this.lastError = null;
    this.lastSeen = null;
    this.closed = false;
    this.queue = Promise.resolve();
    this.queued = 0;
    this.pause = null; // { since, timer } while a short pause is not yet shown

    this.onState = (msg) => {
      if (msg.key !== this.key || this.closed) {
        return;
      }
      this.resources = msg.resources;
      this.pushes = msg.pushes ?? this.pushes ?? 0;
      if (Number.isFinite(msg.readMs)) {
        // How long reading the appliance's state takes, over the last ten reads: the settings show it.
        this.readTimes = [...(this.readTimes ?? []), msg.readMs].slice(-10);
        this.readMs = Math.round(this.readTimes.reduce((a, b) => a + b, 0) / this.readTimes.length);
      }
      this.lastSeen = Date.now();
      this.#resume();
      this.#setOnline(true);
      this.emit('update', this.resources);
    };
    // The helper found the appliance at another address (same device id).
    this.onMoved = (msg) => {
      if (msg.key !== this.key || this.closed) {
        return;
      }
      this.#address(msg.host, msg.mac, msg.from ?? null);
    };
    this.onStatus = (msg) => {
      if (msg.key !== this.key || this.closed) {
        return;
      }
      if (msg.online) {
        this.port = msg.port ?? this.port;
        this.timing = msg.timing ?? null;
        this.identity = msg.identity ?? this.identity;
        this.#address(msg.host, msg.mac);
        this.#resume();
        this.#setOnline(true);
      } else if (msg.error?.stalled) {
        this.#stall(msg.error);
      } else {
        this.#endPause();
        this.#setOnline(false, msg.error ?? null);
      }
    };
    this.onDown = () => {
      this.#endPause();
      this.#setOnline(false, { code: 'helper_down', message: 'helper stopped' });
    };
    this.onRestarted = () => {
      this.open().catch(() => {});
    };
    if (helper) {
      this.attachHelper(helper);
    }
  }

  /** The helper may start after the accessory was restored from cache. */
  attachHelper(helper) {
    this.#detach();
    this.helper = helper;
    helper.on('state', this.onState);
    helper.on('status', this.onStatus);
    helper.on('moved', this.onMoved);
    helper.on('down', this.onDown);
    helper.on('restarted', this.onRestarted);
  }

  #detach() {
    if (!this.helper) {
      return;
    }
    this.helper.off('state', this.onState);
    this.helper.off('status', this.onStatus);
    this.helper.off('moved', this.onMoved);
    this.helper.off('down', this.onDown);
    this.helper.off('restarted', this.onRestarted);
  }

  #request(op, params, timeout) {
    if (!this.helper) {
      return Promise.reject(Object.assign(new Error('The helper process is not running.'), { code: 'helper_down' }));
    }
    return this.helper.request(op, params, timeout);
  }

  /**
   * Said once each way: when it goes, and when it is back. While it stays away the checks go on
   * quietly, whatever the reason given each time; lastError keeps the latest for the settings.
   */
  #setOnline(online, error = null) {
    const changed = online !== this.online || (!online && !this.said);
    this.online = online;
    this.lastError = online ? null : error;
    if (!changed) {
      return;
    }
    this.said = true;
    if (online) {
      this.awayMs = this.downSince ? Date.now() - this.downSince : null;
      this.downSince = null;
    } else {
      this.downSince ??= this.everOnline ? Date.now() : null;
      this.awayMs = null;
    }
    this.everOnline ||= online;
    this.emit('availability', online, error);
  }

  /** No answer for a while: shown only if the silence lasts (see pauseTiming). */
  #stall(error) {
    if (!this.online) {
      this.#setOnline(false, error);
      return;
    }
    if (this.pause) {
      return;
    }
    const pause = { since: Date.now(), timer: null };
    pause.timer = setTimeout(() => {
      if (this.pause === pause) {
        this.pause = null;
        this.emit('resumed', false);
        this.downSince = pause.since; // away since it first went silent, not since it was shown
        this.#setOnline(false, error);
      }
    }, this.graceMs ?? DeviceLink.pauseTiming.graceMs);
    pause.timer.unref?.();
    this.pause = pause;
  }

  /** It answered again within the grace: counted for the daily line, never shown. */
  #resume() {
    const pause = this.pause;
    if (!pause) {
      return;
    }
    this.emit('pause', Date.now() - pause.since);
    this.#endPause(true);
  }

  /** Ends a pause: waiting commands go on when it answered, and stop when it did not. */
  #endPause(answered = false) {
    if (this.pause) {
      clearTimeout(this.pause.timer);
      this.pause = null;
      this.emit('resumed', answered);
    }
  }

  /** Resolves true when a short pause ends with an answer, false when it is shown or waitMs passes. */
  #afterPause() {
    if (!this.pause) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const done = (answered) => {
        clearTimeout(timer);
        this.off('resumed', done);
        resolve(answered);
      };
      const timer = setTimeout(() => done(false), DeviceLink.pauseTiming.waitMs);
      this.on('resumed', done);
    });
  }

  /** Remember where the appliance is now; tell listeners when that changed. */
  #address(host, mac, from = null) {
    const changed = (host && host !== this.host) || (mac && mac !== this.mac);
    const previous = this.host;
    if (host && host !== this.host) {
      this.host = host;
      this.port = null;
    }
    this.mac = mac || this.mac;
    if (changed) {
      this.emit('address', { host: this.host, mac: this.mac, from: from ?? (previous !== this.host ? previous : null) });
    }
  }

  open() {
    return this.#request('open', {
      key: this.key,
      host: this.host,
      port: this.port,
      mac: this.mac,
      expectedDi: this.expectedDi,
      pollInterval: this.pollInterval,
      push: this.push,
      follow: this.follow,
      ...(this.caps ? { caps: this.caps } : {}),
    });
  }

  refresh(delaySeconds = 0) {
    return this.#request('refresh', { key: this.key, delay: delaySeconds }).catch(() => {});
  }

  /** How long the appliance takes to acknowledge a command: the last twenty, averaged. */
  #timed(ms) {
    this.commandTimes = [...(this.commandTimes ?? []), ms].slice(-20);
    this.commandMs = Math.round(this.commandTimes.reduce((a, b) => a + b, 0) / this.commandTimes.length);
    this.emit('timing', this.commandMs);
    this.emit('answered', ms); // each one, for the daily figures
  }

  /**
   * After a 4.00 answer: true once a reading shows the command was carried out, false when the
   * reading made after the write does not show it, null when no reading came in time.
   */
  #carriedOut(write, writeMs = 0) {
    const { freshAfterMs, giveUpMs, longestMs } = DeviceLink.refusedTiming;
    if (writeApplied(this.resources, write)) {
      return Promise.resolve(true);
    }
    // In a slow moment the reading after the write is slow as well (seen: a switch-on answered
    // 4.00 after several seconds, no reading within 7 s, sent again: two beeps). The wait grows
    // with how slow the appliance is just now, up to longestMs.
    const slow = Math.max(this.readMs ?? 0, writeMs);
    const wait = Math.min(longestMs, Math.max(giveUpMs, freshAfterMs + 2 * slow + 1500));
    const since = Date.now();
    return new Promise((resolve) => {
      let done = (value) => {
        clearTimeout(timer);
        this.off('update', onUpdate);
        resolve(value);
      };
      const onUpdate = (resources) => {
        if (writeApplied(resources, write)) {
          done(true);
        } else if (Date.now() - since >= freshAfterMs) {
          done(false); // read after the write, and the change is not there
        }
      };
      // Another command is waiting behind this one: the wait ends, so it is not held up, and this
      // one is not sent again (the newer command is what was asked last).
      const onQueued = () => {
        if (this.queued > 1) {
          this.overtakenCheck = true;
          done(null);
        }
      };
      // No reading after the write at all: nothing shows it was missed, so it is not sent again.
      // The air conditioner's own check still shows the real state if it was not carried out.
      const timer = setTimeout(() => done(null), wait);
      const finish = done;
      done = (value) => { this.off('queued', onQueued); finish(value); };
      this.on('update', onUpdate);
      this.on('queued', onQueued);
      onQueued();
    });
  }

  /**
   * Send writes in turn, one command at a time; rejects with CommandError when one is not
   * acknowledged, and the queue is capped so a stuck appliance is never flooded. `stale` is asked
   * when the command's turn comes: a command overtaken while it waited (a slider dragged over three
   * speeds) is dropped, so only the last value reaches the appliance, with one beep. Resolves with
   * 'stale' then, else with { waitMs, answerMs, checkMs }: how long it waited its turn, how long the
   * appliance took to answer, and how long a 4.00 answer was checked against the next reading, kept
   * apart so a slow moment shows where the time went.
   */
  send(writes, { stale } = {}) {
    if (!writes?.length) {
      return Promise.resolve();
    }
    if (!this.online) {
      return Promise.reject(new CommandError('offline', 'The appliance is not reachable.'));
    }
    if (this.queued >= 12) {
      return Promise.reject(new CommandError('busy', 'Too many commands are waiting for this appliance.'));
    }
    this.queued += 1;
    this.emit('queued');
    const askedAt = Date.now();
    const job = this.queue.then(async () => {
      if (stale?.()) {
        return 'stale';
      }
      if (this.pause && !(await this.#afterPause())) {
        throw new CommandError('offline', 'The appliance did not answer in time.');
      }
      if (stale?.()) {
        return 'stale';
      }
      const waitMs = Date.now() - askedAt;
      let answerMs = 0;
      let checkMs = 0; // after a 4.00 answer: the wait for the reading that shows whether it was carried out
      for (const write of writes) {
        let result;
        let started = Date.now();
        try {
          result = await this.#request('write', { key: this.key, path: write.path, body: write.body }, 15_000);
          answerMs += Date.now() - started;
          if (!result.accepted && result.code === '4.00' && !write.once) {
            // Seen on a real air conditioner with both engines: a correct
            // command is now and then answered 4.00, and the unit may have
            // carried it out all the same (it beeps). Sending it again at once
            // made it beep twice, so the engine's own reading after a write is
            // awaited first; the command is sent once more only when that
            // reading does not show it. No extra question goes to the appliance.
            this.overtakenCheck = false;
            const checkStarted = Date.now();
            const carried = await this.#carriedOut(write, Date.now() - started);
            checkMs += Date.now() - checkStarted;
            if (carried !== false) {
              result = { ...result, accepted: true };
              this.emit(carried ? 'confirmed' : 'unread', write.path.join('/'), this.overtakenCheck);
            } else {
              await sleep(RETRY_REFUSED_MS);
              started = Date.now();
              result = await this.#request('write', { key: this.key, path: write.path, body: write.body }, 15_000);
              answerMs += Date.now() - started;
              this.emit('retried', write.path.join('/'), result.accepted);
            }
          }
        } catch (err) {
          if (err.code === 'timeout' && this.online) {
            // A command with no answer: treated as a pause, shown if the silence lasts.
            this.#stall({ code: 'timeout', stage: 'command', stalled: true, message: 'no answer to a command; still trying' });
          }
          throw new CommandError(err.code ?? 'error', err.message);
        }
        if (!result.accepted) {
          throw new CommandError('refused',
            `The appliance refused the command (${result.code}${result.detail ? `: ${result.detail}` : ''}).`);
        }
        if (write.settleMs) {
          await sleep(write.settleMs);
        }
      }
      this.#timed(answerMs);
      return { waitMs, answerMs, checkMs };
    });
    this.queue = job.catch(() => {}).finally(() => {
      this.queued -= 1;
    });
    return job;
  }

  async close() {
    this.closed = true;
    if (this.pause) {
      clearTimeout(this.pause.timer);
      this.pause = null;
    }
    const helper = this.helper;
    this.#detach();
    if (helper?.running) {
      await helper.request('close', { key: this.key }, 12_000).catch(() => {});
    }
  }
}

/** How long an appliance was away, for the line when it is back; empty when it never was. */
export function awayText(ms) {
  if (!Number.isFinite(ms)) {
    return '';
  }
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
    : `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

const STAGES = {
  session: 'opening the secure session',
  identity: 'asking who it is',
  reading: 'the first reading',
  use: 'normal use',
};

/** Where a connection attempt stopped and after how long, for the "not reachable" line. */
export function failureText(error) {
  if (!error?.message) {
    return '';
  }
  const where = STAGES[error.stage];
  const after = Number.isFinite(error.afterMs) ? `, after ${(error.afterMs / 1000).toFixed(1)}s` : '';
  // The appliance's own refusal, when the engine heard one: protocol words only, never an address.
  const why = typeof error.why === 'string' && error.why ? `; the appliance said: ${error.why.replace(/[^\w ,-]/g, ' ').slice(0, 120)}` : '';
  return ` (${error.message}${where ? `; stopped at: ${where}${after}` : ''}${why})`;
}

/**
 * One part of an appliance seen through the appliance's own link: its readings are the part of the
 * appliance's that `view` picks out, and it is reachable when the appliance is. Nothing is written
 * through it (a washer's second compartment is shown read only).
 */
export class PartLink extends EventEmitter {
  constructor(link, view) {
    super();
    this.link = link;
    this.view = view;
    link.on('update', (resources) => {
      const part = view(resources);
      if (part) {
        this.emit('update', part);
      }
    });
    link.on('availability', (online, error) => this.emit('availability', online, error));
  }

  get online() {
    return this.link.online;
  }

  get resources() {
    return this.view(this.link.resources);
  }

  get awayMs() {
    return this.link.awayMs;
  }

  async send() {
    throw new CommandError('read_only', 'This part of the appliance is shown read only.');
  }
}
