import { awayText, failureText } from '../deviceLink.js';
import { acCommand, buildAcModel, expectedAfter, intendedState } from '../capabilities/ac.js';
import { eveCharacteristics } from './eve.js';
import { mainFirst } from './primary.js';
import { controlError } from './control.js';

/** Which optional services appear by default. Each can be changed per device. */
export const DEFAULT_FEATURES = Object.freeze({
  fan: true,
  fanAutoSwitch: true,
  fanTurboSwitch: true,
  fanSpeedSwitches: false, // extra Low / Medium / High switches
  drySwitch: true,
  fanOnlySwitch: true,
  windFree: true,
  fast: true,
  quiet: true,
  sleep: false,
  smart: false,
  comfort: false,
  twoStep: false,
  motionDirect: false,
  motionIndirect: false,
  light: true,
  beep: false,
  autoClean: false,
  swingLR: false, // left-and-right swing as its own switch; up-and-down is inside the air conditioner page
  humidity: true,
  filter: true,
  filterAlert: false,
  outdoorTemperature: false,
  energyEve: true,
});

const LABELS = {
  fan: 'Fan', dry: 'Dry',
  fanOnly: 'Purify', // the unit's Wind (fan only) mode, named as SmartThings names it
  fanAuto: 'Fan Auto', fanTurbo: 'Turbo',
  fanLow: 'Fan Low', fanMedium: 'Fan Medium', fanHigh: 'Fan High',
  windFree: 'WindFree', fast: 'Fast', quiet: 'Quiet', sleep: 'Sleep', smart: 'Eco', // the unit's Smart comfort mode, which SmartThings shows as Eco
  comfort: 'Comfort',
  twoStep: '2-Step', motionDirect: 'Wind Follows', motionIndirect: 'Wind Avoids',
  light: 'Light Display', beep: 'Beep', autoClean: 'Auto Clean',
  swingLR: 'Swing L-R', // short, so Apple Home does not cut it
  swingUD: 'Swing U-D',
  humidity: 'Humidity', filter: 'Filter', filterAlert: 'Filter Alert',
  outdoor: 'Out Temp', // short, so Apple Home does not cut the appliance name off the tile
};

// What earlier versions called each part, before the appliance name was put
// in front. Used once, to tell a name the plugin gave from one the user typed.
const LEGACY_LABELS = { ...LABELS, light: 'Display Light', outdoor: 'Outdoor Temperature' };

const SETTLE_MS = 10000; // how long a just-written value is shielded from stale reads: an appliance that applies a command but reports it late must not make the tile flip back and forth
const CONFIRM_MS = 12000; // after this an unconfirmed write is reported and dropped
// Apple Home holds a switch or picker until it is answered. The answer comes once the appliance
// acknowledges, or after this, whichever is first; the write carries on behind it, and a later
// failure puts the real state back on the tiles. Short enough that a tap settles at once (a unit
// takes 0.6 to 1.2 s to acknowledge), long enough that a command refused straight away
// (the appliance away, too many waiting) is still answered as a failure.
const QUICK_REPLY_MS = 150;
const PRESET_FEATURES = ['windFree', 'fast', 'quiet', 'sleep', 'smart', 'comfort', 'twoStep', 'motionDirect', 'motionIndirect'];

/**
 * "0.7 s": the appliance's answer. When more went into it, each part and the total:
 * "0.7 s; waited 2.0 s; checked 3.1 s; 5.8 s in all" (waited its turn, checked a 4.00 answer).
 */
export function timing(result, totalMs) {
  const s = (ms) => `${(ms / 1000).toFixed(1)} s`;
  if (!result || typeof result !== 'object' || !Number.isFinite(result.answerMs)) {
    return s(totalMs);
  }
  const parts = [s(result.answerMs)];
  if (result.waitMs >= 300) { parts.push(`waited ${s(result.waitMs)}`); }
  if (result.checkMs > 0) { parts.push(`checked ${s(result.checkMs)}`); }
  if (parts.length > 1) { parts.push(`${s(totalMs)} in all`); }
  return parts.join('; ');
}

/** What a remote changes: compared before and after a dropped power command. */
function remoteView(st) {
  return { power: st.power, mode: st.mode, fan: st.fan, targetTemperature: st.targetTemperature, preset: st.preset };
}

/**
 * Presents one air conditioner as a single HomeKit accessory holding several
 * services. Reads only the normalized model from capabilities/ac.js and sends
 * only normalized commands: it never sees resource paths.
 */
export class AcAccessory {
  /** After this an unconfirmed write is reported (or, for power, sent once more). */
  static confirmMs = CONFIRM_MS;
  static settleMs = SETTLE_MS;
  /** A power command that did not go through is sent once more after this, once the unit answers again. */
  static retryWaitMs = 2000;
  /** How long the second try waits for the unit to answer again: seen on real units, a Wi-Fi drop lasts up to about a minute. */
  static retryOnlineMs = 90000;
  /**
   * Apple Home sends power, mode and fan speed of the air conditioner page as separate writes in
   * one go. They are read together after this short wait, so a scene that switches off is never
   * taken for a switch-on, and one tap sends one command.
   */
  static batchMs = 40;
  /** An "inactive" this soon after the page's speed was dragged to 0 % belongs to that drag. */
  static dragMs = 5000;
  /** How long after the last slider write the slider is moved to the speed's own step. */
  static snapMs = 500;

  constructor({ api, log, accessory, link, displayName, features = {}, style = 'thermostat', tempStep = null }) {
    this.api = api;
    this.hap = api.hap;
    this.log = log;
    this.accessory = accessory;
    this.link = link;
    this.displayName = displayName;
    this.features = { ...DEFAULT_FEATURES, ...features };
    // How Apple Home shows the unit: an air conditioner (fan speed, swing and filter in its own page)
    // or a thermostat. Only the look differs: the same commands go to the unit either way.
    this.style = style === 'heaterCooler' ? 'heaterCooler' : 'thermostat';
    // 1: the dial moves a whole degree on a unit that takes half degrees (never finer than the unit).
    this.tempStep = tempStep === 1 ? 1 : null;
    this.model = null;
    this.pending = new Map(); // kind -> {check, settleUntil, confirmUntil, label}
    this.inflight = new Map(); // kind -> value being sent right now
    this.asked = new Map(); // kind -> the newest value sent for it; an older one never counts as "already asked"
    this.askedAt = new Map(); // kind -> { kind, value, order } of that newest value
    this.services = new Map();
    this.eve = eveCharacteristics(this.hap);
    this.context = accessory.context;
    // The 1.9.4 trial "send together" is gone: drop what it stored.
    delete this.context.togetherRefused;

    // A snapshot from the last successful session lets the accessory keep its
    // services across a restart while the appliance is unreachable.
    if (this.context.resources) {
      this.model = buildAcModel(this.context.resources);
      this.#buildServices();
    }
    this.readAt = 0; // when the appliance last answered a reading; a second try waits for a newer one
    link.on('update', (resources) => {
      this.readAt = Date.now();
      this.#onUpdate(resources);
    });
    link.on('availability', (online, error) => this.#onAvailability(online, error));
    if (link.resources) {
      this.#onUpdate(link.resources);
    }
  }

  /**
   * New options for this unit, saved in the settings while the bridge runs: the tiles are added or
   * removed at once, no restart. Says which tiles came and went.
   */
  applyFeatures(features = {}, options = {}) {
    const before = new Map([...this.services].map(([k, s]) => [k, s.displayName]));
    this.features = { ...DEFAULT_FEATURES, ...features };
    if ('tempStep' in options) {
      this.tempStep = options.tempStep === 1 ? 1 : null;
    }
    if (!this.model) {
      return { added: [], removed: [] };
    }
    this.#buildServices();
    this.#push();
    const after = this.services;
    return {
      added: [...after.keys()].filter((k) => !before.has(k)).map((k) => LABELS[k] ?? k),
      removed: [...before.keys()].filter((k) => !after.has(k)).map((k) => LABELS[k] ?? k),
    };
  }

  /**
   * Whether the Home app draws this accessory by another part. It was seen to take the part with
   * the lowest number, not the one marked primary; the numbers are given by Homebridge when a part
   * is first made and kept from then on. An air conditioner whose climate part was made after its
   * fan (the air-conditioner style chosen later) shows as a fan, or as a switch without the fan.
   * Known only once the bridge has numbered the parts.
   */
  get drawnByAnotherPart() {
    const main = this.services.get('heaterCooler') ?? this.services.get('thermostat');
    return Boolean(main?.iid) && this.accessory.services.some((s) => s !== main && s.subtype && s.iid && s.iid < main.iid);
  }

  /**
   * Puts that right, as taking every part away and back in the options does: the other parts are
   * taken out, the bridge forgets their numbers (it does so a second after a change), and they are
   * made again with new numbers, all after the climate part's. The Home app then has the same
   * parts as new ones: a name typed there for one of them, and an automation using one, are gone.
   * The climate part, with the accessory's room and name, is not touched.
   */
  async climateFirst(waitMs = 2500) {
    const main = this.services.get('heaterCooler') ?? this.services.get('thermostat');
    if (!main || !this.model || this.renumbering || !this.drawnByAnotherPart) {
      return [];
    }
    this.renumbering = true;
    try {
      const { Service } = this.hap;
      const others = this.accessory.services.filter((s) => s !== main && s.UUID !== Service.AccessoryInformation.UUID);
      const names = others.map((s) => s.displayName);
      for (const service of others) {
        this.accessory.removeService(service);
      }
      for (const [key, service] of [...this.services]) {
        if (service !== main) {
          this.services.delete(key);
        }
      }
      // The names this plugin gave are given again; a part made anew has no typed name to keep.
      for (const key of Object.keys(this.context.appliedNames ?? {})) {
        if (this.services.get(key) !== main) {
          delete this.context.appliedNames[key];
        }
      }
      await new Promise((resolve) => { setTimeout(resolve, waitMs); });
      this.#buildServices();
      this.#push();
      return names;
    } finally {
      this.renumbering = false;
    }
  }

  // ----------------------------------------------------------------- state

  get online() {
    return this.link.online && this.model !== null;
  }

  #onUpdate(resources) {
    const previous = this.model;
    this.model = buildAcModel(resources);
    this.context.resources = resources;
    const st = this.model.state;
    if (['cool', 'heat', 'auto'].includes(st.mode)) {
      this.context.lastPrimaryMode = st.mode;
    }
    if (st.fan && st.fan !== 'auto' && st.fan !== 'turbo') {
      this.context.lastManualFan = st.fan;
    }
    if (!previous || JSON.stringify(previous.supports) !== JSON.stringify(this.model.supports)) {
      this.#buildServices();
    }
    this.#push();
  }

  #onAvailability(online, error) {
    if (online) {
      const away = awayText(this.link?.awayMs);
      this.log.info(away ? `[${this.displayName}] answers again after ${away}.` : `[${this.displayName}] connected.`);
      this.#push();
      return;
    }
    if (error?.stalled) {
      this.log.info(`[${this.displayName}] stopped answering; Apple Home shows it as not responding until it answers again.`);
    } else if (error?.code === 'helper_down') { // every appliance at once: the platform says it in one line
      this.log.debug?.(`[${this.displayName}] not reachable${failureText(error)}.`);
    } else if (error?.code === 'timeout' && error?.stage === 'session') {
      // Silence from the start is the everyday case of an appliance switched off at the wall:
      // said calmly, once. A refusal or a session that drops is still a warning.
      this.log.info(`[${this.displayName}] does not answer${failureText(error)}. It may be switched off at the wall; it connects by itself when it is back.`);
    } else {
      this.log.warn(`[${this.displayName}] not reachable${failureText(error)}. Will keep retrying.`);
    }
    const { Characteristic, HapStatusError, HAPStatus } = this.hap;
    // Every tile shows "No Response" in the Home app instead of a stale state, so nobody presses
    // into the silence; the next reading puts the real values back.
    const main = [Characteristic.TargetHeatingCoolingState, Characteristic.Active, Characteristic.On,
      Characteristic.CurrentRelativeHumidity, Characteristic.OccupancyDetected, Characteristic.CurrentTemperature];
    for (const service of this.services.values()) {
      const kind = main.find((c) => service.testCharacteristic(c));
      if (kind) {
        service.updateCharacteristic(kind, new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
      }
    }
  }

  /**
   * The appliance as it is about to be: its reading with every command still on its way or not
   * yet reported back. New commands are decided on this, never on a reading that predates them.
   */
  #intended() {
    const st = this.#requireOnline();
    this.#heldKinds(); // drops what the appliance has confirmed meanwhile
    const open = [...this.askedAt.entries()]
      .filter(([key]) => this.inflight.has(key) || this.pending.has(key))
      .map(([, a]) => a)
      .sort((a, b) => a.order - b.order);
    return open.length ? intendedState({ ...this.model, state: st }, open) : st;
  }

  #requireOnline() {
    if (!this.online) {
      const { HapStatusError, HAPStatus } = this.hap;
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return this.model.state;
  }

  /** Send one normalized command and wait for the appliance to acknowledge it. */
  async #command(kind, value, label = kind, retry = false) {
    const { HapStatusError, HAPStatus } = this.hap;
    this.#requireOnline();
    const key = kind === 'preset' ? `preset:${value.name}` : kind;
    const writes = acCommand({ ...this.model, state: this.#intended() }, kind, value);
    if (writes === null) {
      this.log.warn(`[${this.displayName}] "${label}" is not supported by this appliance.`);
      throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
    }
    if (writes.length === 0) {
      return;
    }
    // One command, one beep. Apple Home often sends the same thing through
    // several tiles at once (thermostat "Cool" and fan "on" both mean power
    // on), and repeats values the appliance already has. Each write makes
    // the appliance beep and costs time, so only a real change is sent.
    const same = JSON.stringify(value);
    const waiting = this.pending.get(key);
    const asked = this.inflight.get('power') ?? this.pending.get('power')?.value;
    const powerOff = asked ? asked === 'false' : !this.model.state.power;
    // A repeat is only a repeat of the newest value asked for. WindFree on, off and on again in
    // quick succession: the last "on" matches the first one still awaiting confirmation, but the
    // "off" came after it, so it must be sent, or the unit ends up off while the tile shows on.
    const repeat = this.asked.get(key) === same
      && (this.inflight.get(key) === same || (waiting?.value === same && Date.now() < waiting.settleUntil));
    if (repeat && !retry) {
      this.log.debug(`[${this.displayName}] ${label}: already on its way; not sent twice.`);
      return;
    }
    if (kind === 'light' && powerOff) {
      // The display is dark while the unit is off; its setting is left alone
      // so it lights again with the next switch-on.
      setTimeout(() => this.#push(), 600);
      return;
    }
    if ((retry || (!waiting && !this.inflight.has(key))) && expectedAfter(kind, value)(this.model.state)) {
      if (retry) {
        // It went through after all (a late report): nothing more to send.
        this.log.info(`[${this.displayName}] ${label}: it went through after all (the appliance reports it); not sent again.`);
        this.pending.delete(key);
        this.link.emit?.('commandOutcome', 'retried-ok');
        return;
      }
      this.log.debug(`[${this.displayName}] ${label}: the appliance is already there; nothing sent.`);
      setTimeout(() => this.#push(), 600);
      return;
    }
    this.inflight.set(key, same);
    this.asked.set(key, same);
    this.askedOrder = (this.askedOrder ?? 0) + 1;
    this.askedAt.set(key, { kind, value, order: this.askedOrder });
    this.#showAsked([kind]);
    const newest = () => this.asked.get(key) === same;
    // What the unit was before a switch-on or switch-off: if it is anything else when the second
    // try is due, someone used the remote meanwhile, and the plugin does not overrule them.
    const before = kind === 'power' && !retry ? remoteView(this.model.state) : null;
    let held = null;
    const hold = () => {
      if (!newest()) { return; } // a later value of this kind is already on its way and held
      // Held twice for a slow answer: once when Apple Home is answered early, once when the
      // appliance acknowledges. If a reading confirmed the command in between, it is done: holding
      // it again would confirm it a second time, and a second try would be logged and counted twice.
      if (held && this.pending.get(key) !== held && held.check(this.model.state)) { return; }
      const now = Date.now();
      held = {
        check: expectedAfter(kind, value), settleUntil: now + AcAccessory.settleMs, confirmUntil: now + AcAccessory.confirmMs, label, value: same,
        kind, raw: value, retry, before,
      };
      this.pending.set(key, held);
      if (kind === 'power') {
        this.#showRequestedPower(Boolean(value));
      }
    };
    let late = false;
    let timer;
    // Seen on a real unit: in Auto mode WindFree is refused (4.00), and asking once more changes
    // nothing. In Auto a refused option is not sent a second time, and the log says why.
    const autoOption = kind === 'preset' && this.model.state.mode === 'auto';
    const toSend = autoOption ? writes.map((w) => ({ ...w, once: true })) : writes;
    const startedAt = Date.now();
    const sent = this.link.send(toSend, { stale: () => !newest() }).finally(() => {
      if (this.inflight.get(key) === same) { this.inflight.delete(key); }
    }).then((result) => {
      if (result === 'stale') {
        // A later value of this kind was asked while this one waited its turn: only that one goes.
        this.log.debug(`[${this.displayName}] ${label}: overtaken by a later value while waiting; not sent.`);
        return;
      }
      hold();
      // One short line per command that reached the appliance: each one is a beep, and when a
      // switch-on is heard as several beeps this shows which commands they were.
      // With how long the appliance took to answer, and, when it had to wait its turn behind another
      // command or a short pause, how long that was: a slow tap shows where the time went.
      this.log.info(`[${this.displayName}] sent: ${label} (${timing(result, Date.now() - startedAt)}).`);
    }, (err) => {
      // Power is the one command sent once more by itself: a timeout on a weak link must not leave
      // someone pressing three times. Nothing changes while the link is good: this runs only on a failure.
      if (kind === 'power' && !retry && newest() && err.code !== 'refused') {
        this.log.info(`[${this.displayName}] ${label} did not get through (${err.message}); sending it once more when the appliance answers.`);
        hold(); // the tile keeps showing what was asked meanwhile
        const shown = this.pending.get(key);
        if (shown) { shown.retrying = true; }
        this.#retryPower(value, label, before, Date.now());
        return;
      }
      if (retry) {
        this.link.emit?.('commandOutcome', 'not-carried');
      }
      const hint = autoOption && err.code === 'refused' ? ' The unit is in Auto mode, where it may not take this option: choose Cool (or another mode) first.' : '';
      this.log.warn(`[${this.displayName}] ${label} failed${retry ? ' again' : ''}: ${err.message}${hint}`);
      if (late) {
        // HomeKit was already told "done": put the real state back on screen,
        // unless a later value of this kind is already on its way.
        if (newest()) {
          this.pending.delete(key);
          this.#showRealState();
        }
        return;
      }
      if (newest()) {
        this.#showRealState(); // the value was shown at once on the other tiles: put theirs back too
      }
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    });
    const quick = new Promise((resolve) => { timer = setTimeout(() => resolve('late'), QUICK_REPLY_MS); });
    let outcome;
    try {
      outcome = await Promise.race([sent, quick]);
    } finally {
      clearTimeout(timer);
    }
    if (outcome === 'late') {
      late = true;
      hold(); // keep the requested value on screen while the appliance catches up
    }
  }

  /**
   * A power command is shown on every tile of the accessory at once. Without
   * this the fan, switches and light stay "on" until the appliance reports,
   * and the Home app reads "Powered On" for some seconds after switching off.
   */
  #showRequestedPower(on) {
    const { Characteristic } = this.hap;
    this.services.get('fan')?.updateCharacteristic(Characteristic.Active, on ? 1 : 0);
    this.services.get('heaterCooler')?.updateCharacteristic(Characteristic.Active, on ? 1 : 0);
    if (on) {
      return;
    }
    this.services.get('thermostat')?.updateCharacteristic(
      Characteristic.CurrentHeatingCoolingState, Characteristic.CurrentHeatingCoolingState.OFF);
    this.services.get('heaterCooler')?.updateCharacteristic(
      Characteristic.CurrentHeaterCoolerState, Characteristic.CurrentHeaterCoolerState.INACTIVE);
    for (const service of this.services.values()) {
      if (service.sl?.isOn) {
        service.updateCharacteristic(Characteristic.On, false);
      }
    }
    this.services.get('light')?.updateCharacteristic(Characteristic.On, false);
  }

  #showRealState() {
    if (this.link.resources) {
      this.#onUpdate(this.link.resources);
    }
  }

  /** Kinds whose characteristics must not be overwritten by a stale read yet. */
  #heldKinds() {
    const held = new Set();
    const now = Date.now();
    const st = this.model.state;
    for (const [key, p] of this.pending) {
      if (p.check(st)) {
        this.pending.delete(key);
        if (p.retry) {
          this.log.info(`[${this.displayName}] "${p.label}" carried out on the second try.`);
          this.link.emit?.('commandOutcome', 'retried-ok');
        }
      } else if (now < p.settleUntil || p.retrying) {
        held.add(key.split(':')[0]);
      } else if (now >= p.confirmUntil && key === 'power' && !p.retry && this.asked.get(key) === p.value) {
        // Accepted but not carried out, as seen on a real unit at night: sent once more, the tile
        // keeps showing what was asked meanwhile, so it does not flip back and forth.
        p.retrying = true;
        held.add(key);
        this.log.info(`[${this.displayName}] the appliance accepted "${p.label}" but did not apply it; sending it once more.`);
        this.#retryPower(p.raw, p.label, p.before, this.readAt - 1);
      } else if (now >= p.confirmUntil) {
        this.pending.delete(key);
        if (p.retry) {
          this.link.emit?.('commandOutcome', 'not-carried');
        }
        const shown = st[key.split(':')[0]];
        const reports = shown === undefined || typeof shown === 'object' ? '' : ` (it reports ${shown})`;
        if (!p.retry) {
          this.link.emit?.('commandOutcome', 'not-applied');
        }
        this.log.warn(`[${this.displayName}] the appliance accepted "${p.label}" but did not apply it${reports}. Showing its real state.`);
      }
    }
    return held;
  }

  /**
   * Send a power command once more, after a short wait and once the appliance answers a reading
   * newer than `readAfter`, so the decision is made on its real state, not on one from before
   * the drop. No reading is added for this: the next ordinary one is used.
   */
  #retryPower(value, label, before, readAfter) {
    const same = JSON.stringify(value);
    const started = Date.now();
    const release = () => {
      if (this.pending.get('power')?.retrying) {
        this.pending.delete('power');
      }
    };
    const attempt = () => {
      if (this.asked.get('power') !== same) {
        release(); // someone asked for something else meanwhile: that one counts
        return;
      }
      const fresh = this.online && this.readAt > readAfter;
      if (!fresh && Date.now() - started < AcAccessory.retryOnlineMs) {
        setTimeout(attempt, 1000).unref?.();
        return;
      }
      if (!fresh) {
        release();
        this.log.warn(`[${this.displayName}] ${label} not sent again: the appliance did not answer. Showing its real state.`);
        this.link.emit?.('commandOutcome', 'not-carried');
        this.#showRealState();
        return;
      }
      const st = this.model.state;
      if (!expectedAfter('power', value)(st) && before && JSON.stringify(remoteView(st)) !== JSON.stringify(before)) {
        release();
        this.log.info(`[${this.displayName}] ${label} not sent again: the appliance was changed meanwhile, by its remote perhaps. Showing its real state.`);
        this.link.emit?.('commandOutcome', 'not-carried');
        this.#showRealState();
        return;
      }
      this.#command('power', value, label, true).catch(() => {
        release();
        this.#showRealState();
      });
    };
    setTimeout(attempt, AcAccessory.retryWaitMs).unref?.();
  }

  // -------------------------------------------------------------- services

  #service(key, type, name, wanted) {
    const subtype = `sl-${key}`;
    let service = this.accessory.getServiceById(type, subtype);
    if (!wanted) {
      if (service) {
        this.accessory.removeService(service);
      }
      this.services.delete(key);
      return null;
    }
    if (!service) {
      service = this.accessory.addService(type, name, subtype);
    }
    const { Characteristic } = this.hap;
    service.setCharacteristic(Characteristic.Name, name);
    this.#applyName(key, service, name);
    this.services.set(key, service);
    return service;
  }

  /**
   * Names a tile. The plugin's name is followed (appliance renamed in the
   * settings, new naming scheme) only while the tile still carries the name
   * this plugin last gave it. A name typed in the Home app is kept through
   * updates and restarts; only resetting the accessory brings ours back.
   */
  #applyName(key, service, name) {
    const { Characteristic } = this.hap;
    const applied = (this.context.appliedNames ??= {});
    if (!service.testCharacteristic(Characteristic.ConfiguredName)) {
      service.addOptionalCharacteristic(Characteristic.ConfiguredName);
      service.setCharacteristic(Characteristic.ConfiguredName, name);
      applied[key] = name;
      return;
    }
    // Tiles made by earlier versions carry no record: fall back to what
    // those versions wrote.
    const last = applied[key] ?? (key === 'thermostat' ? this.context.appliedName : LEGACY_LABELS[key]);
    const current = service.getCharacteristic(Characteristic.ConfiguredName).value;
    if (last === undefined || current === last) {
      if (current !== name) {
        service.setCharacteristic(Characteristic.ConfiguredName, name);
      }
      applied[key] = name;
    } else {
      applied[key] = last;
    }
  }

  /** Every part carries the appliance name, so each one is unique for Siri. */
  #label(key) {
    return `${this.displayName} ${LABELS[key] ?? key}`;
  }

  /**
   * A tile's answer when Apple Home asks for it. A value just asked for stays on the tile until the
   * appliance reports it (or the settle time ends), whether the plugin pushes a reading or the Home
   * app asks again in between: the same rule as #push, so the tile does not go back and forth.
   */
  #shown(characteristic, kinds, read) {
    return () => {
      const st = this.#requireOnline();
      const held = this.#heldKinds();
      return kinds.some((k) => held.has(k)) ? characteristic.value : read(st);
    };
  }

  #switch(key, wanted, isOn, setOn) {
    const { Service, Characteristic } = this.hap;
    const service = this.#service(key, Service.Switch, this.#label(key), wanted);
    if (!service) {
      return;
    }
    const on = service.getCharacteristic(Characteristic.On);
    on.onGet(this.#shown(on, switchKinds(key), (st) => Boolean(isOn(st))))
      .onSet(async (value) => {
        await setOn(Boolean(value), this.#intended());
      });
    service.sl = { isOn };
  }

  #buildServices() {
    const { Service, Characteristic } = this.hap;
    const s = this.model.supports;
    const f = this.features;

    this.accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'Samsung')
      .setCharacteristic(Characteristic.Model, this.model.model || 'Air Conditioner')
      .setCharacteristic(Characteristic.SerialNumber, `local-${String(this.context.deviceId ?? '').slice(-12) || 'unknown'}`)
      .setCharacteristic(Characteristic.FirmwareRevision, /^\d+(\.\d+){0,2}$/.test(this.model.firmware ?? '') ? this.model.firmware : '0.0.0');

    this.#buildMain();
    // The climate part is the face of the accessory: first among its parts, as on a new accessory.
    mainFirst(this.accessory, this.services.get('heaterCooler') ?? this.services.get('thermostat'));
    this.#buildFan(Boolean(s.fan) && f.fan);

    // Dry and Fan Only have no HomeKit thermostat state, so they are switches.
    const modeSwitch = (key, mode, enabled) => this.#switch(key, Boolean(s.modes?.[mode]) && enabled,
      (st) => st.power === true && st.mode === mode,
      async (on, st) => {
        if (on) {
          await this.#setMode(mode);
        } else if (st.power && st.mode === mode) {
          // Leaving the mode returns to the last main mode; power stays on.
          const back = [this.context.lastPrimaryMode, 'cool', 'auto', 'heat'].find((m) => m && s.modes?.[m]);
          if (back) {
            await this.#setMode(back);
          }
        }
      });
    modeSwitch('dry', 'dry', f.drySwitch);
    modeSwitch('fanOnly', 'fan', f.fanOnlySwitch);

    // Fan speeds as explicit switches, so Auto and Turbo are real choices and
    // not positions on a slider.
    const speeds = s.fan?.speeds ?? {};
    const speedSwitch = (key, speed, enabled) => this.#switch(key, speed in speeds && enabled,
      (st) => st.fan === speed,
      async (on, st) => {
        if (on) {
          await this.#command('fan', speed, `fan ${speed}`);
        } else if (st.fan === speed) {
          // A fan speed cannot be "nothing": fall back to the previous one.
          const fallbacks = speed === 'auto'
            ? [this.context.lastManualFan, 'medium', 'low', 'high']
            : ['auto', this.context.lastManualFan, 'medium', 'low'];
          const back = fallbacks.find((x) => x && x !== speed && x in speeds);
          if (back) {
            await this.#command('fan', back, `fan ${back}`);
          }
        }
      });
    speedSwitch('fanAuto', 'auto', f.fanAutoSwitch);
    speedSwitch('fanTurbo', 'turbo', f.fanTurboSwitch);
    speedSwitch('fanLow', 'low', f.fanSpeedSwitches);
    speedSwitch('fanMedium', 'medium', f.fanSpeedSwitches);
    speedSwitch('fanHigh', 'high', f.fanSpeedSwitches);

    // Comfort modes. Off on an inactive switch is a no-op (see acCommand).
    for (const name of PRESET_FEATURES) {
      const viaPreset = Boolean(s.presets?.names.includes(name));
      const viaResource = name === 'windFree' && !viaPreset && Boolean(s.windFreeResource);
      this.#switch(name, (viaPreset || viaResource) && f[name],
        (st) => (viaResource ? st.windFreeResource === true : st.preset === name),
        async (on) => {
          if (viaResource) {
            await this.#command('windFreeResource', on, LABELS[name]);
          } else {
            await this.#command('preset', { name, on }, `${LABELS[name]} ${on ? 'on' : 'off'}`);
          }
        });
    }

    this.#switch('beep', Boolean(s.beep) && f.beep, (st) => st.beep, (on) => this.#command('beep', on));
    this.#switch('autoClean', Boolean(s.autoClean) && f.autoClean, (st) => st.autoClean, (on) => this.#command('autoClean', on, 'auto clean'));

    // Up and down on a switch of its own, with the air conditioner look when there is no fan tile to carry it.
    const fanTile = Boolean(s.fan) && f.fan;
    this.#switch('swingUD', this.style === 'heaterCooler' && !fanTile && this.#verticalSwing(),
      (st) => st.power === true && this.#verticalShown(st) === 1, (on) => this.#setAxisSwing('vertical', on));

    // Left and right on a switch of its own; up and down is on the fan tile: each moves its axis only.
    const sideways = Boolean(s.swing?.options.some((o) => o === 'horizontal' || o === 'both'));
    this.#switch('swingLR', sideways && f.swingLR, (st) => st.power === true && (st.swing === 'horizontal' || st.swing === 'both'),
      (on) => this.#setAxisSwing('horizontal', on));

    const light = this.#service('light', Service.Lightbulb, this.#label('light'), Boolean(s.light) && f.light);
    const lightOn = light?.getCharacteristic(Characteristic.On);
    lightOn?.onGet(this.#shown(lightOn, ['light', 'power'], lightShown))
      .onSet((value) => this.#command('light', Boolean(value), 'display light'));

    const humidity = this.#service('humidity', Service.HumiditySensor, this.#label('humidity'), s.humidity === true && f.humidity);
    humidity?.getCharacteristic(Characteristic.CurrentRelativeHumidity)
      .onGet(() => this.#requireOnline().humidity ?? 0);

    const filter = this.#service('filter', Service.FilterMaintenance, this.#label('filter'), Boolean(s.filter) && f.filter);
    filter?.getCharacteristic(Characteristic.FilterChangeIndication).onGet(() => this.#filterIndication(this.#requireOnline()));
    filter?.getCharacteristic(Characteristic.FilterLifeLevel).onGet(() => this.#filterLife(this.#requireOnline()));

    // A sensor Apple Home shows, notifies about and can start an automation with: on while the filter needs cleaning.
    const filterAlert = this.#service('filterAlert', Service.OccupancySensor, this.#label('filterAlert'), Boolean(s.filter) && f.filterAlert);
    filterAlert?.getCharacteristic(Characteristic.OccupancyDetected).onGet(() => this.#filterIndication(this.#requireOnline()));

    const outdoor = this.#service('outdoor', Service.TemperatureSensor, this.#label('outdoor'),
      Boolean(s.outdoorTemperature) && f.outdoorTemperature);
    outdoor?.getCharacteristic(Characteristic.CurrentTemperature)
      .setProps({ minValue: -55, maxValue: 100 })
      .onGet(() => this.#requireOnline().outdoorTemperature ?? 0);

    this.#eveHost();
  }

  /**
   * Eve's power and energy readings sit on the air conditioner's main tile, thermostat or air
   * conditioner alike. 1.10.2 had moved them to the fan tile while a tap on the tile sent swing; the
   * cause turned out to be Apple Home repeating the last control used, so they are back. Any other
   * tile that still carries them is cleared.
   */
  #eveHost() {
    const host = this.services.get(this.style === 'thermostat' ? 'thermostat' : 'heaterCooler') ?? null;
    for (const service of this.services.values()) {
      if (service !== host && service.testCharacteristic(this.eve.Consumption) + service.testCharacteristic(this.eve.TotalConsumption)) {
        this.#eve(service, false);
      }
    }
    if (host) {
      this.#eve(host);
    }
  }

  /**
   * The unit's own tile: an air conditioner or a thermostat, as chosen for all of them. Switching
   * replaces the one tile with the other; a name typed for it in the Home app goes along.
   */
  #buildMain() {
    const { Service, Characteristic } = this.hap;
    const cooler = this.style === 'heaterCooler';
    const [key, other, Type, OtherType] = cooler
      ? ['heaterCooler', 'thermostat', Service.HeaterCooler, Service.Thermostat]
      : ['thermostat', 'heaterCooler', Service.Thermostat, Service.HeaterCooler];
    const old = this.accessory.getServiceById(OtherType, `sl-${other}`);
    if (old) {
      const applied = (this.context.appliedNames ??= {});
      const given = applied[other] ?? (other === 'thermostat' ? this.context.appliedName : undefined);
      const typed = old.testCharacteristic(Characteristic.ConfiguredName)
        ? old.getCharacteristic(Characteristic.ConfiguredName).value : undefined;
      this.accessory.removeService(old);
      this.services.delete(other);
      if (typed && given !== undefined && typed !== given && !this.accessory.getServiceById(Type, `sl-${key}`)) {
        const fresh = this.accessory.addService(Type, this.displayName, `sl-${key}`);
        fresh.addOptionalCharacteristic(Characteristic.ConfiguredName);
        fresh.setCharacteristic(Characteristic.ConfiguredName, typed);
        applied[key] = given; // still the plugin's name, so the typed one is kept
      }
    }
    if (cooler) {
      this.#buildHeaterCooler();
    } else {
      this.#buildThermostat();
    }
  }

  /** Adds or removes an optional characteristic; returns it when wanted. */
  #optional(service, Char, wanted) {
    const has = service.testCharacteristic(Char);
    if (!wanted) {
      if (has) {
        service.removeCharacteristic(service.getCharacteristic(Char));
      }
      return null;
    }
    if (!has) {
      service.addOptionalCharacteristic(Char);
    }
    return service.getCharacteristic(Char);
  }

  /** A temperature characteristic moved into the unit's range, widening first so no step rejects the stored value. */
  #temperatureRange(char, range) {
    char.setProps({ minValue: Math.min(range.min, char.props.minValue), maxValue: Math.max(range.max, char.props.maxValue) });
    if (typeof char.value !== 'number' || char.value < range.min || char.value > range.max) {
      char.updateValue(Math.min(range.max, Math.max(range.min, this.model.state.targetTemperature ?? 24)));
    }
    return char.setProps({ minValue: range.min, maxValue: range.max, minStep: this.#homeStep() });
  }

  /**
   * How far the dial moves in Apple Home, in Celsius (HomeKit's own unit). A unit in Fahrenheit: 0.5,
   * about one degree Fahrenheit, so the dial moves a Fahrenheit degree at a time (a whole Celsius degree
   * would skip about 2 °F). A unit in Celsius: the step it reports (a whole degree when it says none),
   * or a whole degree when that is chosen for a unit that takes less. Never finer than the unit takes.
   */
  #homeStep() {
    if (this.model?.state.temperatureUnit === 'F') {
      return 0.5;
    }
    const own = this.model?.supports.temperatureRange?.step > 0 ? this.model.supports.temperatureRange.step : 1;
    return this.tempStep === 1 && own < 1 ? 1 : own;
  }

  /** The step in Apple Home, for the tests and the settings page. */
  get homeStep() {
    return this.#homeStep();
  }

  /**
   * One end of the heating-cooling range Apple Home shows: it reads the unit's one target and sets it.
   * When one end is moved Apple Home also sends the other, unchanged: that one is skipped, so it cannot
   * undo the move or send a second command.
   */
  #rangeEnd(char, range) {
    this.#temperatureRange(char, range)
      .onGet(this.#shown(char, ['targetTemperature'], (st) => this.#clampTarget(st.targetTemperature)))
      .onSet(async (value) => {
        if (Number(value) === this.#clampTarget(this.#intended().targetTemperature)) {
          return;
        }
        await this.#command('targetTemperature', Number(value), `target ${value}°C`);
      });
  }

  /**
   * The air conditioner page, as Apple Home draws it for a heater-cooler: power, mode and the target
   * temperature, with fan speed, up-and-down swing, filter and humidity inside the same page, each
   * only when the unit has it. The separate tiles chosen per appliance stay as they are.
   */
  #buildHeaterCooler() {
    const { Service, Characteristic } = this.hap;
    const s = this.model.supports;
    const T = Characteristic.TargetHeaterCoolerState;
    const service = this.#service('heaterCooler', Service.HeaterCooler, this.displayName, true);
    service.setPrimaryService(true);

    const active = service.getCharacteristic(Characteristic.Active);
    active.onGet(this.#shown(active, ['power'], (st) => (st.power ? 1 : 0)))
      .onSet((value) => this.#coolerWrite({ active: Number(value) }));

    const valid = [];
    if (s.modes?.auto) {
      valid.push(T.AUTO);
    }
    if (s.modes?.heat) {
      valid.push(T.HEAT);
    }
    if (s.modes?.cool || !valid.length) {
      valid.push(T.COOL);
    }
    const target = service.getCharacteristic(T);
    if (!valid.includes(target.value)) {
      target.updateValue(valid[valid.length - 1]);
    }
    target.setProps({ validValues: valid })
      .onGet(this.#shown(target, ['mode'], (st) => this.#coolerTarget(st)))
      .onSet((value) => this.#coolerWrite({ target: Number(value) }));
    const current = service.getCharacteristic(Characteristic.CurrentHeaterCoolerState);
    current.onGet(this.#shown(current, ['power', 'mode'], (st) => this.#coolerCurrent(st)));
    service.getCharacteristic(Characteristic.CurrentTemperature)
      .setProps({ minValue: -40, maxValue: 100, minStep: 0.1 })
      .onGet(() => this.#requireOnline().currentTemperature ?? 0);

    // One target temperature on the unit: each threshold Apple Home shows is that same target.
    // Cooling when the unit cools, heating when it heats, and both when it has Auto: Apple Home draws
    // Auto as a range and shows "Set to (null)" with one end missing.
    const range = s.temperatureRange ?? { min: 16, max: 30, step: 1 };
    const auto = Boolean(s.modes?.auto);
    const cools = Boolean(s.modes?.cool) || !s.modes?.heat;
    for (const [Char, wanted] of [
      [Characteristic.CoolingThresholdTemperature, cools || auto], [Characteristic.HeatingThresholdTemperature, Boolean(s.modes?.heat) || auto],
    ]) {
      const char = this.#optional(service, Char, wanted);
      if (char) {
        this.#rangeEnd(char, range);
      }
    }
    service.getCharacteristic(Characteristic.TemperatureDisplayUnits)
      .setProps({ validValues: [Characteristic.TemperatureDisplayUnits.CELSIUS] })
      .onGet(() => Characteristic.TemperatureDisplayUnits.CELSIUS)
      .onSet(() => {});

    // Fan speed: the same steps as the fan tile, 0 % is Auto.
    const manual = this.#manualSpeeds();
    const speed = this.#optional(service, Characteristic.RotationSpeed, manual.length > 0);
    speed?.setProps({ minValue: 0, maxValue: 100, minStep: 100 / manual.length })
      .onGet(this.#shown(speed, ['fan'], (st) => this.#rotation(st)))
      .onSet((value) => this.#coolerWrite({ speed: Number(value) }));

    // No swing in this page. Seen on real units (and on Sensibo's): Apple Home's tap on the tile
    // repeats the last on/off control used in the page, so a swing here turned a tap meant for power
    // into a swing. Up and down sits on the fan tile instead (see #buildFan), else on its own switch.
    this.#optional(service, Characteristic.SwingMode, false);

    const filter = Boolean(s.filter);
    this.#optional(service, Characteristic.FilterChangeIndication, filter)
      ?.onGet(() => this.#filterIndication(this.#requireOnline()));
    this.#optional(service, Characteristic.FilterLifeLevel, filter)
      ?.onGet(() => this.#filterLife(this.#requireOnline()));
    this.#optional(service, Characteristic.CurrentRelativeHumidity, s.humidity === true)
      ?.onGet(() => this.#requireOnline().humidity ?? 0);
    // Power and energy for Eve sit on this tile too, as on the thermostat (see #eveHost).
  }

  /**
   * One swing axis asked for: up and down (fan tile, or its own switch) or left and right (its own
   * switch). A tap while the unit is off switches it on, with one beep, and leaves the swing as the
   * unit has it: a switched-off unit does not apply swing (seen: "accepted but did not apply").
   */
  async #setAxisSwing(axis, on) {
    if (!this.#intended().power) {
      await this.#command('power', true, 'power on');
      setTimeout(() => this.#showAsked(['swing']), AcAccessory.batchMs);
      return;
    }
    const next = axisSwing(this.model.supports.swing.options, this.#intended().swing, axis, on);
    if (next === null) {
      setTimeout(() => this.#push(), 600);
      return;
    }
    await this.#command('swing', next, `swing ${next}`);
  }

  /**
   * For the Matter side (src/matter/side.js): the unit as it is about to be, and the same commands
   * the tiles send, so one beep, the queue and "No Response" are the same whichever way it is asked.
   */
  get matter() {
    return {
      // Away (or not heard from yet in this run): as it was last known, so it is there from the start.
      state: () => (!this.model ? null : this.online ? this.#intended() : this.model.state),
      supports: () => this.model?.supports ?? null,
      manualSpeeds: () => this.#manualSpeeds(),
      percent: (st) => this.#rotation(st),
      verticalSwing: () => Boolean(this.model) && this.#verticalSwing(),
      setMode: (mode) => (mode === 'off' ? this.#command('power', false, 'power off') : this.#setMode(mode)),
      setTarget: async (celsius) => {
        const wanted = this.#clampTarget(Number(celsius));
        if (wanted !== this.#intended().targetTemperature) {
          await this.#command('targetTemperature', wanted, `target ${wanted}°C`);
        }
      },
      // A percentage as on the speed slider: 0 is Auto, and a unit that is off is switched on as it was left.
      setFan: async (percent) => {
        if (!this.#intended().power) {
          // Off and asked for nothing: left off. Asked for a speed: switched on, as it was left.
          if (percent > 0) {
            await this.#command('power', true, 'power on');
          }
          return;
        }
        await this.#setSpeed(percent);
      },
      setSwing: (axis, on) => this.#setAxisSwing(axis, on),
    };
  }

  /**
   * For a desktop app that runs this plugin (src/easyBridge.js): every control and reading the unit
   * has, whether or not its tile is switched on in the settings, read from the state already held,
   * and set through the same commands the tiles send (one beep, the queue, the same shields).
   */
  get control() {
    return {
      online: () => this.online,
      features: () => this.#controlFeatures(),
      set: (key, value) => this.#controlSet(key, value),
    };
  }

  #controlFeatures() {
    if (!this.model) {
      return [];
    }
    const s = this.model.supports;
    const st = this.online ? this.#intended() : this.model.state;
    const has = (key) => this.services.has(key);
    const out = [];
    const add = (feature) => out.push(feature);
    if (s.power) {
      add({ key: 'power', label: 'Power', type: 'bool', value: st.power === true, inHome: true, group: 'main' });
    }
    if (s.targetTemperature) {
      const range = s.temperatureRange ?? { min: 16, max: 30, step: 1 };
      add({ key: 'targetTemperature', label: 'Target Temperature', type: 'number', value: st.targetTemperature ?? null,
        min: range.min, max: range.max, step: range.step, unit: '°C', inHome: true, group: 'main' });
    }
    const modes = CONTROL_MODES.filter(([mode]) => s.modes?.[mode]);
    if (modes.length) {
      add({ key: 'mode', label: 'Mode', type: 'enum', value: st.mode ?? null, options: modes.map(([value, label]) => ({ value, label })),
        inHome: true, group: 'mode' });
    }
    const speeds = s.fan?.speeds ?? {};
    const fanOptions = CONTROL_SPEEDS.filter(([speed]) => speed in speeds);
    if (s.fan && fanOptions.length) {
      const manualOnMain = has('heaterCooler') && this.#manualSpeeds().length > 0;
      add({ key: 'fan', label: 'Fan', type: 'enum', value: st.fan ?? null, options: fanOptions.map(([value, label]) => ({ value, label })),
        inHome: has('fan') || manualOnMain || ['fanAuto', 'fanTurbo', 'fanLow', 'fanMedium', 'fanHigh'].some(has), group: 'fan' });
    }
    for (const name of PRESET_FEATURES) {
      const viaPreset = Boolean(s.presets?.names.includes(name));
      const viaResource = name === 'windFree' && !viaPreset && Boolean(s.windFreeResource);
      if (viaPreset || viaResource) {
        add({ key: name, label: LABELS[name], type: 'bool', value: viaResource ? st.windFreeResource === true : st.preset === name,
          inHome: has(name), group: 'feature' });
      }
    }
    if (s.light) {
      add({ key: 'light', label: LABELS.light, type: 'bool', value: lightShown(st), inHome: has('light'), group: 'feature' });
    }
    if (s.beep) {
      add({ key: 'beep', label: LABELS.beep, type: 'bool', value: st.beep === true, inHome: has('beep'), group: 'feature' });
    }
    if (s.autoClean) {
      add({ key: 'autoClean', label: LABELS.autoClean, type: 'bool', value: st.autoClean === true, inHome: has('autoClean'), group: 'feature' });
    }
    if (this.#verticalSwing()) {
      const onFanTile = has('fan') && this.services.get('fan').testCharacteristic(this.hap.Characteristic.SwingMode);
      add({ key: 'swingUD', label: LABELS.swingUD, type: 'bool', value: st.power === true && this.#verticalShown(st) === 1,
        inHome: has('swingUD') || onFanTile, group: 'swing' });
    }
    if (s.swing?.options.some((o) => o === 'horizontal' || o === 'both')) {
      add({ key: 'swingLR', label: LABELS.swingLR, type: 'bool', value: st.power === true && (st.swing === 'horizontal' || st.swing === 'both'),
        inHome: has('swingLR'), group: 'swing' });
    }
    const reading = (key, label, value, unit, inHome) => add({ key, label, type: 'reading', value: value ?? null, unit, inHome, readOnly: true, group: 'reading' });
    if (typeof st.currentTemperature === 'number') {
      reading('currentTemperature', 'Current Temperature', st.currentTemperature, '°C', true);
    }
    if (s.humidity === true) {
      reading('humidity', LABELS.humidity, st.humidity, '%', has('humidity') || Boolean(this.services.get('heaterCooler')?.testCharacteristic(this.hap.Characteristic.CurrentRelativeHumidity)));
    }
    if (s.outdoorTemperature) {
      reading('outdoorTemperature', LABELS.outdoor, st.outdoorTemperature, '°C', has('outdoor'));
    }
    if (s.filter) {
      reading('filterLife', LABELS.filter, this.#filterLife(st), '%', has('filter') || Boolean(this.services.get('heaterCooler')?.testCharacteristic(this.hap.Characteristic.FilterLifeLevel)));
    }
    if (s.powerWatts) {
      reading('powerWatts', 'Power Now', st.powerWatts, 'W', this.features.energyEve);
    }
    if (s.energyKWh) {
      reading('energyKWh', 'Energy Total', st.energyKWh, 'kWh', this.features.energyEve);
    }
    return out;
  }

  async #controlSet(key, value) {
    const feature = this.#controlFeatures().find((f) => f.key === key);
    if (!feature) {
      throw new Error(`"${key}" is not a control of ${this.displayName}.`);
    }
    if (feature.type === 'reading') {
      throw new Error(`"${feature.label}" is a reading and cannot be set.`);
    }
    if (feature.type === 'bool' && typeof value !== 'boolean') {
      throw new Error(`"${feature.label}" takes true or false.`);
    }
    if (feature.type === 'enum' && !feature.options.some((o) => o.value === value)) {
      throw new Error(`"${feature.label}" takes one of: ${feature.options.map((o) => o.value).join(', ')}.`);
    }
    if (feature.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new Error(`"${feature.label}" takes a number.`);
    }
    if (!this.online) {
      throw new Error(`${this.displayName} is not reachable right now.`);
    }
    const s = this.model.supports;
    try {
      if (key === 'power') {
        await this.#command('power', value, value ? 'power on' : 'power off');
      } else if (key === 'targetTemperature') {
        const step = feature.step > 0 ? feature.step : 1;
        const wanted = this.#clampTarget(Math.round(value / step) * step);
        if (wanted !== this.#intended().targetTemperature) {
          await this.#command('targetTemperature', wanted, `target ${wanted}°C`);
        }
      } else if (key === 'mode') {
        await this.#setMode(value);
      } else if (key === 'fan') {
        await this.#command('fan', value, `fan ${value}`);
      } else if (PRESET_FEATURES.includes(key)) {
        const viaResource = key === 'windFree' && !s.presets?.names.includes(key) && Boolean(s.windFreeResource);
        if (viaResource) {
          await this.#command('windFreeResource', value, LABELS[key]);
        } else {
          await this.#command('preset', { name: key, on: value }, `${LABELS[key]} ${value ? 'on' : 'off'}`);
        }
      } else if (key === 'light') {
        await this.#command('light', value, 'display light');
      } else if (key === 'beep') {
        await this.#command('beep', value);
      } else if (key === 'autoClean') {
        await this.#command('autoClean', value, 'auto clean');
      } else if (key === 'swingUD') {
        await this.#setAxisSwing('vertical', value);
      } else if (key === 'swingLR') {
        await this.#setAxisSwing('horizontal', value);
      }
    } catch (err) {
      throw controlError(err, this.displayName, feature.label);
    }
    // What the tiles show next: the value asked for, until the unit reports otherwise.
    this.#push();
    return this.#controlFeatures().find((f) => f.key === key)?.value ?? null;
  }

  /** Power, mode and speed from one tap of the page, read together (see batchMs). */
  #coolerWrite(part) {
    return this.#batched('cooler', part, (parts) => this.#coolerApply(parts));
  }

  /** Writes to one tile that arrive together are read together, after batchMs. */
  #batched(tile, part, apply) {
    const all = (this.batches ??= new Map());
    let batch = all.get(tile);
    if (!batch) {
      batch = { parts: {} };
      all.set(tile, batch);
      batch.done = new Promise((resolve) => { setTimeout(resolve, AcAccessory.batchMs); }).then(() => {
        if (all.get(tile) === batch) {
          all.delete(tile);
        }
        return apply(batch.parts);
      });
      // A slider stops anywhere, the unit has a few speeds: Apple Home keeps the dragged value, so the
      // speed step is put back on every slider once the finger has let go (snapMs after the last
      // write). Done sooner, it pulled the slider back under the finger and the drag felt slow.
      batch.done.finally(() => {
        if (batch.parts.speed !== undefined) {
          clearTimeout(this.snapTimer);
          this.snapTimer = setTimeout(() => this.#showAsked(['fan']), AcAccessory.snapMs);
          this.snapTimer.unref?.();
        }
      }).catch(() => {});
    }
    Object.assign(batch.parts, part);
    return batch.done;
  }

  /**
   * Switching on from a tile: Apple Home sends a fan speed of its own with it (100 %, Turbo, when the
   * unit was on Auto). That is not a choice of the user's: the unit comes back as it was left, mode,
   * temperature and fan speed alike, and its speed is shown again at once.
   */
  #switchOnSpeed(speed) {
    if (speed !== undefined) {
      this.log.debug(`[${this.displayName}] switching on: the speed Apple Home sent with it is not sent; the unit keeps its own.`);
      setTimeout(() => this.#showAsked(['fan']), AcAccessory.batchMs);
    }
  }

  async #coolerApply({ active, target, speed }) {
    const T = this.hap.Characteristic.TargetHeaterCoolerState;
    const wasOff = !this.#intended().power;
    if (active === 0) {
      // The speed slider dragged to the bottom with nothing else asked: Auto, as on the fan tile.
      // Any other "inactive" (the tile, Siri, a scene) switches off.
      // Seen on a real unit: when the answer to the speed was slow, Apple Home sent "inactive" a few
      // seconds after the speed, not with it. So an "inactive" soon after a 0 % speed is the same drag.
      const since = this.zeroSpeedAt ? Date.now() - this.zeroSpeedAt : null;
      const dragged = speed === 0 || (since !== null && since < AcAccessory.dragMs);
      if (since !== null && speed !== 0 && since < 3 * AcAccessory.dragMs) {
        // Measured, to set dragMs on real figures: how long after the slider reached 0 % Apple Home
        // sent its "inactive", and what was made of it.
        this.log.info(`[${this.displayName}] Apple Home sent "off" ${(since / 1000).toFixed(1)} s after the speed slider reached 0 %: ${dragged && target === undefined
          ? `taken as part of that drag (Auto, the unit stays on; window ${AcAccessory.dragMs / 1000} s)` : 'taken as a switch-off'}.`);
      }
      if (dragged && target === undefined) {
        this.zeroSpeedAt = 0;
        if (speed === 0) {
          await this.#setSpeed(0);
        }
        // Apple Home takes the tile for switched off as soon as it sends "inactive". The unit stays
        // on, so that is put right at once, after Apple Home has stored its own value.
        setTimeout(() => this.#showAsked(['power']), AcAccessory.batchMs);
        return;
      }
      await this.#command('power', false, 'power off');
      return;
    }
    // Switching on with the mode the tile already shows is no choice of mode: the unit comes back in
    // its own (Dry and Fan Only included, which the tile can only show as another mode).
    const same = active === 1 && wasOff && target === this.#coolerTarget(this.#intended());
    const mode = target === undefined || same ? undefined : target === T.HEAT ? 'heat' : target === T.COOL ? 'cool' : 'auto';
    if (mode && this.model?.supports.modes?.[mode]) {
      await this.#setMode(mode);
    } else if (active === 1 && wasOff) {
      await this.#command('power', true, 'power on');
    }
    if (active === 1 && wasOff) {
      this.#switchOnSpeed(speed);
    } else if (speed !== undefined) {
      if (speed === 0) {
        this.zeroSpeedAt = Date.now();
      }
      await this.#setSpeed(speed);
    }
  }

  #coolerTarget(st) {
    const T = this.hap.Characteristic.TargetHeaterCoolerState;
    const has = (m) => Boolean(this.model.supports.modes?.[m]);
    if (st.mode === 'heat' && has('heat')) {
      return T.HEAT;
    }
    if (st.mode === 'cool' && has('cool')) {
      return T.COOL;
    }
    // Auto, and Dry or Fan Only (their own switches show which one is on).
    return has('auto') ? T.AUTO : has('cool') || !has('heat') ? T.COOL : T.HEAT;
  }

  #coolerCurrent(st) {
    const C = this.hap.Characteristic.CurrentHeaterCoolerState;
    if (!st.power) {
      return C.INACTIVE;
    }
    if (st.mode === 'heat') {
      return C.HEATING;
    }
    if (st.mode === 'cool' || st.mode === 'dry') {
      return C.COOLING;
    }
    if (st.mode === 'fan' || st.currentTemperature === null || st.targetTemperature === null) {
      return C.IDLE;
    }
    return st.currentTemperature > st.targetTemperature ? C.COOLING
      : st.currentTemperature < st.targetTemperature ? C.HEATING : C.IDLE;
  }

  #buildThermostat() {
    const { Service, Characteristic } = this.hap;
    const s = this.model.supports;
    const T = Characteristic.TargetHeatingCoolingState;
    const service = this.#service('thermostat', Service.Thermostat, this.displayName, true);
    service.setPrimaryService(true);

    const valid = [T.OFF];
    if (s.modes?.heat) {
      valid.push(T.HEAT);
    }
    if (s.modes?.cool) {
      valid.push(T.COOL);
    }
    if (s.modes?.auto) {
      valid.push(T.AUTO);
    }
    service.getCharacteristic(T)
      .setProps({ validValues: valid })
      .onGet(this.#shown(service.getCharacteristic(T), ['power', 'mode'], (st) => this.#targetState(st)))
      .onSet(async (value) => {
        if (value === T.OFF) {
          await this.#command('power', false, 'power off');
          return;
        }
        await this.#setMode(value === T.HEAT ? 'heat' : value === T.COOL ? 'cool' : 'auto');
      });
    service.getCharacteristic(Characteristic.CurrentHeatingCoolingState)
      .onGet(this.#shown(service.getCharacteristic(Characteristic.CurrentHeatingCoolingState), ['power', 'mode'], (st) => this.#currentState(st)));
    service.getCharacteristic(Characteristic.CurrentTemperature)
      .setProps({ minValue: -40, maxValue: 100, minStep: 0.1 })
      .onGet(() => this.#requireOnline().currentTemperature ?? 0);

    const range = s.temperatureRange ?? { min: 16, max: 30, step: 1 };
    const target = service.getCharacteristic(Characteristic.TargetTemperature);
    // Move the stored value into range first so setProps cannot reject it.
    if (typeof target.value !== 'number' || target.value < range.min || target.value > range.max) {
      target.updateValue(Math.min(range.max, Math.max(range.min, this.model.state.targetTemperature ?? 24)));
    }
    target.setProps({ minValue: range.min, maxValue: range.max, minStep: this.#homeStep() })
      .onGet(this.#shown(target, ['targetTemperature'], (st) => this.#clampTarget(st.targetTemperature)))
      .onSet((value) => this.#command('targetTemperature', Number(value), `target ${value}°C`));

    // Apple Home draws Auto (and Dry or Fan, shown as Auto) as a range between a heating and a cooling
    // temperature: without the two it shows "Set to (null)" and no control. The unit has one target, so
    // both ends show it, and moving either end sets it. The end Apple Home sends back unchanged is skipped,
    // so it cannot undo the end that was moved.
    for (const Char of [Characteristic.CoolingThresholdTemperature, Characteristic.HeatingThresholdTemperature]) {
      const char = this.#optional(service, Char, valid.includes(T.AUTO));
      if (char) {
        this.#rangeEnd(char, range);
      }
    }

    // Celsius only: the appliance's own unit is converted in the model.
    service.getCharacteristic(Characteristic.TemperatureDisplayUnits)
      .setProps({ validValues: [Characteristic.TemperatureDisplayUnits.CELSIUS] })
      .onGet(() => Characteristic.TemperatureDisplayUnits.CELSIUS)
      .onSet(() => {});

    this.#eve(service);
  }

  /**
   * Energy readings for apps that understand Eve's characteristics. Apple's
   * Home app has no power or energy type, so they are not forced into one.
   */
  #eve(service, here = true) {
    const s = this.model.supports;
    const eveWanted = this.features.energyEve && here;
    for (const [key, Char, supported] of [
      ['powerWatts', this.eve.Consumption, s.powerWatts], ['energyKWh', this.eve.TotalConsumption, s.energyKWh],
    ]) {
      const has = service.testCharacteristic(Char);
      if (supported && eveWanted) {
        if (!has) {
          service.addOptionalCharacteristic(Char);
        }
        service.getCharacteristic(Char).onGet(() => this.#requireOnline()[key] ?? 0);
      } else if (has) {
        service.removeCharacteristic(service.getCharacteristic(Char));
      }
    }
  }

  #buildFan(wanted) {
    const { Service, Characteristic } = this.hap;
    const service = this.#service('fan', Service.Fanv2, this.#label('fan'), wanted);
    if (!service) {
      return;
    }
    const s = this.model.supports;
    const manual = this.#manualSpeeds();
    const step = manual.length ? 100 / manual.length : 100;

    // The fan tile mirrors power but never switches the air conditioner off:
    // HomeKit sends "inactive" when the slider is dragged to zero.
    service.getCharacteristic(Characteristic.Active)
      .onGet(this.#shown(service.getCharacteristic(Characteristic.Active), ['power'], (st) => (st.power ? 1 : 0)))
      .onSet((value) => this.#batched('fan', { active: Number(value) }, (parts) => this.#fanTileApply(parts)));

    if (manual.length) {
      service.getCharacteristic(Characteristic.RotationSpeed)
        .setProps({ minValue: 0, maxValue: 100, minStep: step })
        .onGet(this.#shown(service.getCharacteristic(Characteristic.RotationSpeed), ['fan'], (st) => this.#rotation(st)))
        .onSet((value) => this.#batched('fan', { speed: Number(value) }, (parts) => this.#fanTileApply(parts)));
    }
    if (s.fan.speeds.auto !== undefined) {
      service.getCharacteristic(Characteristic.TargetFanState)
        .onGet(this.#shown(service.getCharacteristic(Characteristic.TargetFanState), ['fan'], (st) => (st.fan === 'auto' ? 1 : 0)))
        .onSet(async (value) => {
          const st = this.#intended();
          if (value === 1) {
            await this.#command('fan', 'auto', 'fan auto');
          } else if (st.fan === 'auto') {
            const back = [this.context.lastManualFan, 'medium', 'low', 'high'].find((x) => x && manual.includes(x));
            if (back) {
              await this.#command('fan', back, `fan ${back}`);
            }
          }
        });
    }
    if (s.swing && this.style === 'heaterCooler' && this.#verticalSwing()) {
      // With the air conditioner look the fan tile's Oscillate is up and down, beside the speed.
      service.getCharacteristic(Characteristic.SwingMode)
        .onGet(this.#shown(service.getCharacteristic(Characteristic.SwingMode), ['swing'], (st) => this.#verticalShown(st)))
        .onSet((value) => this.#setAxisSwing('vertical', value === 1));
    } else if (s.swing) {
      service.getCharacteristic(Characteristic.SwingMode)
        .onGet(this.#shown(service.getCharacteristic(Characteristic.SwingMode), ['swing'], (st) => (st.swing && st.swing !== 'off' ? 1 : 0)))
        .onSet(async (value) => {
          const on = ['both', 'vertical', 'horizontal'].find((o) => s.swing.options.includes(o));
          await this.#command('swing', value === 1 ? on : 'off', `swing ${value === 1 ? on : 'off'}`);
        });
    } else if (service.testCharacteristic(Characteristic.SwingMode)) {
      service.removeCharacteristic(service.getCharacteristic(Characteristic.SwingMode));
    }
  }

  /** The fan tile: switches on, never off; its slider sets the speed (0 % is Auto). */
  async #fanTileApply({ active, speed }) {
    const wasOff = !this.#intended().power;
    if (active === 1 && wasOff) {
      await this.#command('power', true, 'power on');
      this.#switchOnSpeed(speed);
      return;
    }
    if (active === 0 && !wasOff) {
      this.log.debug(`[${this.displayName}] ignoring "fan off": the fan tile does not power off the air conditioner.`);
      setTimeout(() => this.#showAsked(['power']), AcAccessory.batchMs);
    }
    if (speed !== undefined) {
      await this.#setSpeed(speed);
    }
  }

  // --------------------------------------------------------------- helpers

  #verticalSwing() {
    return Boolean(this.model.supports.swing?.options.some((o) => o === 'vertical' || o === 'both'));
  }

  #verticalShown(st) {
    return st.swing === 'vertical' || st.swing === 'both' ? 1 : 0;
  }

  /** A fan-speed slider position: 0 % is Auto and never powers the unit off, the rest step over the manual speeds. */
  async #setSpeed(value) {
    const manual = this.#manualSpeeds();
    if (value <= 0 || !manual.length) {
      // Zero on the slider means Auto, as in homebridge-smartthings-oauth.
      if (this.model.supports.fan?.speeds.auto !== undefined && this.#intended().fan !== 'auto') {
        await this.#command('fan', 'auto', 'fan auto');
      } else {
        setTimeout(() => this.#push(), 600);
      }
      return;
    }
    const step = 100 / manual.length;
    const index = Math.min(manual.length - 1, Math.max(0, Math.round(value / step) - 1));
    await this.#command('fan', manual[index], `fan ${manual[index]}`);
  }

  #manualSpeeds() {
    const speeds = this.model.supports.fan?.speeds ?? {};
    return ['low', 'medium', 'high', 'turbo'].filter((x) => x in speeds);
  }

  #rotation(st) {
    const manual = this.#manualSpeeds();
    // Auto shows as 0 %: the slider has no position of its own for it.
    const index = manual.indexOf(st.fan);
    return index < 0 ? 0 : Math.round(((index + 1) * 100) / manual.length);
  }

  async #setMode(mode) {
    const st = this.#intended();
    if (!st.power) {
      await this.#command('power', true, 'power on');
    }
    // The appliance comes back in the mode it was left in: when that is the
    // mode asked for, switching on is the only command (and the only beep).
    if (st.mode !== mode) {
      await this.#command('mode', mode, `mode ${mode}`);
    }
  }

  #targetState(st) {
    const T = this.hap.Characteristic.TargetHeatingCoolingState;
    const has = (m) => Boolean(this.model.supports.modes?.[m]);
    if (!st.power) {
      return T.OFF;
    }
    if (st.mode === 'heat' && has('heat')) {
      return T.HEAT;
    }
    if (st.mode === 'cool' && has('cool')) {
      return T.COOL;
    }
    // Auto, and the modes HomeKit has no thermostat state for (Dry, Fan Only:
    // their own switches show which one is active).
    return has('auto') ? T.AUTO : has('cool') ? T.COOL : T.HEAT;
  }

  #currentState(st) {
    const C = this.hap.Characteristic.CurrentHeatingCoolingState;
    if (!st.power || st.mode === 'fan') {
      return C.OFF;
    }
    if (st.mode === 'heat') {
      return C.HEAT;
    }
    if (st.mode === 'cool' || st.mode === 'dry') {
      return C.COOL;
    }
    if (st.currentTemperature === null || st.targetTemperature === null) {
      return C.OFF;
    }
    return st.currentTemperature > st.targetTemperature ? C.COOL
      : st.currentTemperature < st.targetTemperature ? C.HEAT : C.OFF;
  }

  #clampTarget(value) {
    const range = this.model.supports.temperatureRange ?? { min: 16, max: 30 };
    return Math.min(range.max, Math.max(range.min, value ?? range.min));
  }

  #filterIndication(st) {
    const due = ['wash', 'replace'].includes(st.filterStatus) || (st.alarms ?? []).some((a) => /^FilterAlarm/i.test(a));
    return due ? 1 : 0;
  }

  #filterLife(st) {
    return Math.min(100, Math.max(0, 100 - (st.filterUsagePercent ?? 0)));
  }

  /** Push the appliance's real state to HomeKit, shielding fresh writes. */
  #push() {
    if (!this.online) {
      return;
    }
    const held = this.#heldKinds();
    this.#render(this.model.state, (...kinds) => !kinds.some((k) => held.has(k)), true);
  }

  /**
   * A command just asked for is shown at once on every tile that carries it: fan speed inside the
   * air conditioner page and on the fan tile, swing inside and outside, the speed switches, and so
   * on. The appliance's own report then confirms it, as before; a command that fails puts the real
   * state back.
   */
  #showAsked(kinds) {
    try {
      if (!this.online) {
        return;
      }
      const asked = new Set(kinds);
      this.#render(this.#intended(), (...k) => k.some((x) => asked.has(x)), false);
    } catch { /* only the look; the next reading puts everything right */ }
  }

  /**
   * Writes a state to the tiles. `pick` says which kinds of value to write; `live` adds the
   * readings (temperatures, humidity, filter, energy), which only the appliance itself reports.
   */
  #render(st, pick, live) {
    const { Characteristic } = this.hap;
    const free = pick;
    const get = (key) => this.services.get(key);

    const thermostat = get('thermostat');
    if (thermostat) {
      if (free('power', 'mode')) {
        thermostat.updateCharacteristic(Characteristic.TargetHeatingCoolingState, this.#targetState(st));
        thermostat.updateCharacteristic(Characteristic.CurrentHeatingCoolingState, this.#currentState(st));
      }
      if (live && st.currentTemperature !== null) {
        thermostat.updateCharacteristic(Characteristic.CurrentTemperature, st.currentTemperature);
      }
      if (free('targetTemperature') && st.targetTemperature !== null) {
        thermostat.updateCharacteristic(Characteristic.TargetTemperature, this.#clampTarget(st.targetTemperature));
        for (const c of [Characteristic.CoolingThresholdTemperature, Characteristic.HeatingThresholdTemperature]) {
          if (thermostat.testCharacteristic(c)) {
            thermostat.updateCharacteristic(c, this.#clampTarget(st.targetTemperature));
          }
        }
      }
      if (live && thermostat.testCharacteristic(this.eve.Consumption) && st.powerWatts !== undefined) {
        thermostat.updateCharacteristic(this.eve.Consumption, st.powerWatts ?? 0);
      }
      if (live && thermostat.testCharacteristic(this.eve.TotalConsumption) && st.energyKWh) {
        thermostat.updateCharacteristic(this.eve.TotalConsumption, st.energyKWh);
      }
    }

    const cooler = get('heaterCooler');
    if (cooler) {
      const has = (c) => cooler.testCharacteristic(c);
      if (free('power')) {
        cooler.updateCharacteristic(Characteristic.Active, st.power ? 1 : 0);
      }
      if (free('power', 'mode')) {
        cooler.updateCharacteristic(Characteristic.CurrentHeaterCoolerState, this.#coolerCurrent(st));
      }
      if (free('mode')) {
        cooler.updateCharacteristic(Characteristic.TargetHeaterCoolerState, this.#coolerTarget(st));
      }
      if (live && st.currentTemperature !== null) {
        cooler.updateCharacteristic(Characteristic.CurrentTemperature, st.currentTemperature);
      }
      if (free('targetTemperature') && st.targetTemperature !== null) {
        for (const c of [Characteristic.CoolingThresholdTemperature, Characteristic.HeatingThresholdTemperature]) {
          if (has(c)) {
            cooler.updateCharacteristic(c, this.#clampTarget(st.targetTemperature));
          }
        }
      }
      if (free('fan') && has(Characteristic.RotationSpeed)) {
        cooler.updateCharacteristic(Characteristic.RotationSpeed, this.#rotation(st));
      }
      if (free('swing') && has(Characteristic.SwingMode)) {
        cooler.updateCharacteristic(Characteristic.SwingMode, st.swing === 'vertical' || st.swing === 'both' ? 1 : 0);
      }
      if (live && has(Characteristic.FilterChangeIndication)) {
        cooler.updateCharacteristic(Characteristic.FilterChangeIndication, this.#filterIndication(st));
        cooler.updateCharacteristic(Characteristic.FilterLifeLevel, this.#filterLife(st));
      }
      if (live && has(Characteristic.CurrentRelativeHumidity) && st.humidity !== null && st.humidity !== undefined) {
        cooler.updateCharacteristic(Characteristic.CurrentRelativeHumidity, st.humidity);
      }
      if (live && has(this.eve.Consumption) && st.powerWatts !== undefined) {
        cooler.updateCharacteristic(this.eve.Consumption, st.powerWatts ?? 0);
      }
      if (live && has(this.eve.TotalConsumption) && st.energyKWh) {
        cooler.updateCharacteristic(this.eve.TotalConsumption, st.energyKWh);
      }
    }

    const fan = get('fan');
    if (fan) {
      if (free('power')) {
        fan.updateCharacteristic(Characteristic.Active, st.power ? 1 : 0);
      }
      if (free('fan')) {
        if (fan.testCharacteristic(Characteristic.RotationSpeed)) {
          fan.updateCharacteristic(Characteristic.RotationSpeed, this.#rotation(st));
        }
        if (fan.testCharacteristic(Characteristic.TargetFanState)) {
          fan.updateCharacteristic(Characteristic.TargetFanState, st.fan === 'auto' ? 1 : 0);
        }
      }
      if (free('swing') && fan.testCharacteristic(Characteristic.SwingMode)) {
        const shown = this.style === 'heaterCooler' && this.#verticalSwing() ? this.#verticalShown(st) : (st.swing && st.swing !== 'off' ? 1 : 0);
        fan.updateCharacteristic(Characteristic.SwingMode, shown);
      }
    }

    for (const [key, service] of this.services) {
      if (service.sl?.isOn && free(...switchKinds(key))) {
        service.updateCharacteristic(Characteristic.On, Boolean(service.sl.isOn(st)));
      }
    }
    if (free('light', 'power')) {
      get('light')?.updateCharacteristic(Characteristic.On, lightShown(st));
    }
    if (!live) {
      return;
    }
    if (st.humidity !== null && st.humidity !== undefined) {
      get('humidity')?.updateCharacteristic(Characteristic.CurrentRelativeHumidity, st.humidity);
    }
    get('filter')?.updateCharacteristic(Characteristic.FilterChangeIndication, this.#filterIndication(st));
    get('filter')?.updateCharacteristic(Characteristic.FilterLifeLevel, this.#filterLife(st));
    get('filterAlert')?.updateCharacteristic(Characteristic.OccupancyDetected, this.#filterIndication(st));
    if (this.model?.supports?.filter) {
      // Said once each way, so the log shows when the filter asked for cleaning and when that ended.
      const due = this.#filterIndication(st) === 1;
      if (this.context.filterDue !== undefined && this.context.filterDue !== due) {
        this.log.info(`[${this.displayName}] ${due ? 'the filter needs cleaning.' : 'the filter is clean again.'}`);
      }
      this.context.filterDue = due;
    }
    if (st.outdoorTemperature !== undefined) {
      get('outdoor')?.updateCharacteristic(Characteristic.CurrentTemperature, st.outdoorTemperature);
    }
    // The outdoor unit reports a new figure only while it runs; switched off, it keeps the last one.
    // Apps that read StatusActive (Eve) then show the reading as not current.
    get('outdoor')?.updateCharacteristic(Characteristic.StatusActive, Boolean(st.power));
  }
}

/**
 * The commands a switch tile waits on. Power is one of them: switching the unit off shows every
 * switch off at once, and that must not be undone by a reading taken before the unit reported it.
 */
function switchKinds(key) {
  return key === 'dry' || key === 'fanOnly' ? ['power', 'mode'] : key === 'swingLR' || key === 'swingUD' ? ['swing', 'power']
    : key.startsWith('fan') ? ['fan', 'power'] : PRESET_FEATURES.includes(key) ? ['preset', 'windFreeResource', 'power'] : [key, 'power'];
}

/**
 * One swing axis switched on or off without touching the other: up and down inside the air
 * conditioner page, left and right on its own switch. On adds the axis (the other one moving
 * becomes both), off takes it away (both becomes the other). Null when nothing changes.
 */
export function axisSwing(options, now, axis, on) {
  const other = axis === 'vertical' ? 'horizontal' : 'vertical';
  const has = (o) => options.includes(o);
  const moving = now === axis || now === 'both';
  if (on === moving) {
    return null;
  }
  if (on) {
    return now === other && has('both') ? 'both' : has(axis) ? axis : has('both') ? 'both' : null;
  }
  return now === 'both' && has(other) ? other : 'off';
}

/** Up and down, as inside the air conditioner page. */
export function verticalSwing(options, now, on) {
  return axisSwing(options, now, 'vertical', on);
}

/**
 * The display is dark while the air conditioner is off, whatever its light
 * setting says. Showing it "on" then would make the tile read "Powered On".
 */
/** The modes and fan speeds a desktop app is offered, with the names the tiles use. */
const CONTROL_MODES = [['cool', 'Cool'], ['heat', 'Heat'], ['auto', 'Auto'], ['dry', 'Dry'], ['fan', 'Purify']];
const CONTROL_SPEEDS = [['auto', 'Auto'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['turbo', 'Turbo']];

function lightShown(state) {
  return Boolean(state.power) && Boolean(state.light);
}

/** The accessory is named exactly as the user typed it. */
export function accessoryName(name) {
  return String(name || '').trim() || 'Samsung AC';
}
