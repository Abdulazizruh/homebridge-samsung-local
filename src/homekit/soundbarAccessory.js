/**
 * A Samsung soundbar over its IP control (2.0.32, issue #11): one accessory in the bridge, with a
 * switch for its power, a light whose brightness is the volume (the one slider a scene in Apple Home
 * can set; off is muted), and, where asked for, a switch for each input. Read every few seconds; the
 * soundbar sends nothing by itself.
 */
import { SOUNDBAR_INPUTS } from '../soundbar/client.js';

const POLL_MS = 3000; // while it is on: a change made on the soundbar or its remote shows within about 3 s (2.0.34)
const OFF_POLL_MS = 15_000; // while it is off or out of reach
const MISSES = 3; // readings in a row without an answer before it shows as not responding

export const soundbarInputsOf = (entry) => (Array.isArray(entry?.soundbarInputs) ? entry.soundbarInputs : [])
  .filter((code) => SOUNDBAR_INPUTS.some(([c]) => c === code));

export class SoundbarAccessory {
  constructor({ api, log, accessory, entry, name, client, pollMs = POLL_MS, offPollMs = OFF_POLL_MS }) {
    this.api = api;
    this.hap = api.hap;
    this.log = log;
    this.accessory = accessory;
    this.entry = entry;
    this.displayName = name;
    this.client = client;
    this.pollMs = pollMs;
    this.offPollMs = offPollMs;
    this.state = { power: false, volume: 0, muted: false, input: null };
    this.online = false;
    this.misses = 0;
    this.reached = false;
    this.listeners = [];
    this.services = new Map();
    this.context = accessory.context;
    this.#build();
  }

  onChange(fn) { this.listeners.push(fn); }

  #applyName(key, service, name) {
    const { Characteristic } = this.hap;
    const applied = (this.context.appliedNames ??= {});
    if (!service.testCharacteristic(Characteristic.ConfiguredName)) {
      service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    }
    const current = service.getCharacteristic(Characteristic.ConfiguredName).value;
    // A name changed in the Home app stays; only the one this plugin gave is followed.
    if (!current || current === applied[key]) {
      service.updateCharacteristic(Characteristic.ConfiguredName, name);
      service.updateCharacteristic(Characteristic.Name, name);
      applied[key] = name;
    }
  }

  #failed(what, err) {
    const { HapStatusError, HAPStatus } = this.hap;
    this.log.warn(`[${this.displayName}] could not ${what}: ${err.message}`);
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  #build() {
    const { Service, Characteristic: C } = this.hap;
    const info = this.accessory.getService(Service.AccessoryInformation);
    info?.setCharacteristic(C.Manufacturer, 'Samsung').setCharacteristic(C.Model, this.entry.model || 'Soundbar');
    const keep = new Set([info]);
    const add = (type, key, name) => {
      const service = this.accessory.getServiceById(type, key) ?? this.accessory.addService(type, name, key);
      this.#applyName(key, service, name);
      keep.add(service);
      this.services.set(key, service);
      return service;
    };
    // The power switch is the accessory's first part, so the Home app draws the soundbar by it.
    const power = add(Service.Switch, 'power', this.displayName);
    power.setPrimaryService?.(true);
    power.getCharacteristic(C.On).onGet(() => this.state.power).onSet(async (v) => {
      try {
        await this.client.setPower(Boolean(v));
        this.state.power = Boolean(v);
        this.#soon();
      } catch (err) {
        throw this.#failed(v ? 'switch it on' : 'switch it off', err);
      }
    });
    if (this.entry.soundbarVolume !== false) {
      const light = add(Service.Lightbulb, 'volume', `${this.displayName} Volume`);
      light.getCharacteristic(C.On).onGet(() => this.state.power && !this.state.muted).onSet(async (v) => {
        try {
          if (v && !this.state.power) {
            await this.client.setPower(true);
            this.state.power = true;
          }
          if (this.state.power && Boolean(v) === this.state.muted) {
            await this.client.setMute(!v);
            this.state.muted = !v;
          }
          this.#soon();
        } catch (err) {
          throw this.#failed(v ? 'turn the sound on' : 'mute it', err);
        }
      });
      light.getCharacteristic(C.Brightness).onGet(() => this.state.volume).onSet(async (v) => {
        try {
          await this.client.setVolume(Number(v));
          this.state.volume = Number(v);
          this.#soon();
        } catch (err) {
          throw this.#failed('set the volume', err);
        }
      });
    }
    for (const code of soundbarInputsOf(this.entry)) {
      const label = SOUNDBAR_INPUTS.find(([c]) => c === code)[1];
      const sw = add(Service.Switch, `input:${code}`, `${this.displayName} ${label}`);
      sw.getCharacteristic(C.On).onGet(() => this.state.power && this.state.input === code).onSet(async (v) => {
        if (!v) {
          // An input is left by choosing another: this one shows the soundbar's own state again.
          setTimeout(() => this.#push(), 300).unref?.();
          return;
        }
        try {
          if (!this.state.power) {
            await this.client.setPower(true);
            this.state.power = true;
          }
          await this.client.setInput(code);
          this.state.input = code;
          this.#push();
          this.#soon();
        } catch (err) {
          throw this.#failed(`choose ${label}`, err);
        }
      });
    }
    // Parts no longer asked for leave; the rest keep their rooms and names.
    for (const service of [...this.accessory.services]) {
      if (!keep.has(service)) {
        this.accessory.removeService(service);
      }
    }
  }

  #push() {
    const C = this.hap.Characteristic;
    const { HapStatusError, HAPStatus } = this.hap;
    const lost = !this.online && this.misses >= MISSES;
    for (const [key, service] of this.services) {
      if (lost) {
        service.updateCharacteristic(C.On, new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
        continue;
      }
      if (key === 'power') {
        service.updateCharacteristic(C.On, this.state.power);
      } else if (key === 'volume') {
        service.updateCharacteristic(C.On, this.state.power && !this.state.muted);
        service.updateCharacteristic(C.Brightness, Math.max(0, Math.min(100, Math.round(this.state.volume))));
      } else {
        service.updateCharacteristic(C.On, this.state.power && this.state.input === key.slice('input:'.length));
      }
    }
    this.listeners.forEach((fn) => { try { fn(); } catch { /* a listener's own matter */ } });
  }

  /** One reading of the soundbar; what a model lacks is left as it was. */
  async read() {
    const optional = async (fn, fallback) => {
      try {
        return await fn();
      } catch (err) {
        if (err.code === 'unsupported') { return fallback; }
        throw err;
      }
    };
    try {
      const power = await this.client.power();
      const next = { ...this.state, power };
      if (power) {
        next.volume = (await optional(() => this.client.volume(), null)) ?? this.state.volume;
        next.muted = await optional(() => this.client.muted(), this.state.muted);
        next.input = await optional(() => this.client.input(), this.state.input);
      }
      this.state = next;
      if (!this.online && this.misses >= MISSES) {
        this.log.info(`[${this.displayName}] answers again.`);
      } else if (!this.reached) {
        this.log.info(`[${this.displayName}] reached over IP control; it is ${power ? 'on' : 'off'}.`);
      }
      this.reached = true;
      this.online = true;
      this.misses = 0;
    } catch (err) {
      this.misses += 1;
      if (this.misses === MISSES) {
        this.online = false;
        this.log.warn(`[${this.displayName}] does not answer: ${err.message}.`);
      }
    }
    this.#push();
  }

  #soon() {
    clearTimeout(this.soonTimer);
    this.soonTimer = setTimeout(() => this.read(), 1500);
    this.soonTimer.unref?.();
  }

  start() {
    const loop = async () => {
      if (this.stopped) { return; }
      await this.read();
      if (this.stopped) { return; }
      this.timer = setTimeout(loop, this.online && this.state.power ? this.pollMs : this.offPollMs);
      this.timer.unref?.();
    };
    loop();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.soonTimer);
  }
}
