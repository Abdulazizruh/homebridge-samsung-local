import { awayText, failureText } from '../deviceLink.js';
import { applianceWrites, buildApplianceModel, partWanted, zoneLabel } from '../capabilities/appliance.js';
import { eveCharacteristics } from './eve.js';
import { markPrimary } from './primary.js';

// The same rules as the air conditioner's: a value just asked for is shown from the moment it is
// sent until the appliance reports it, for at most HOLD_MS; Apple Home gets its answer after at most
// QUICK_REPLY_MS while a slow appliance is still acknowledging, and the command carries on behind it.
const HOLD_MS = 10000;
const QUICK_REPLY_MS = 1200;
const LABELS = {
  power: '', speed: '', clean: 'Clean', airQuality: 'Air Quality', humidity: 'Humidity', battery: 'Battery',
  running: 'Running', timer: 'Timer', kidsLock: 'Kids Lock', alert: 'Alert', targetHumidity: 'Target Humidity', 'boost.fridge': 'Power Cool', 'boost.freezer': 'Power Freeze',
};

/**
 * Any appliance read by the shared reader (air purifier, dehumidifier, refrigerator,
 * robot vacuum, oven, …) as one HomeKit accessory: one service per part the appliance
 * reports and the owner left switched on.
 *
 * Readings are sensors. Controls are trials until confirmed on a real appliance of
 * that type: a command counts as done only once the appliance accepted it, and the
 * tile returns to what the appliance itself reports a few seconds later.
 */
export class ApplianceAccessory {
  constructor({ api, log, accessory, link, displayName, features = {}, kind = 'unknown' }) {
    this.api = api;
    this.hap = api.hap;
    this.log = log;
    this.accessory = accessory;
    this.link = link;
    this.displayName = displayName;
    this.context = accessory.context;
    this.features = features ?? {};
    this.kind = kind;
    this.eve = eveCharacteristics(this.hap);
    this.services = new Map(); // part id -> service
    this.pending = new Map(); // part id -> { value, until }
    this.model = this.#read(this.context.resources ?? {});
    this.shape = null;
    this.#build();
    link.on('update', (resources) => this.#onUpdate(resources));
    link.on('availability', (online, error) => this.#onAvailability(online, error));
    if (link.resources) {
      this.#onUpdate(link.resources);
    } else {
      this.#push();
    }
  }

  /**
   * The appliance's reading, with the settings each compartment has listed kept: a reading that
   * leaves them out (as the washer's course list was, 2.0.26) does not take its switches away.
   */
  #read(resources) {
    const model = buildApplianceModel(resources, this.kind);
    const known = (this.context.zoneOptions ??= {});
    for (const part of model.parts.filter((p) => p.type === 'zone')) {
      known[part.id] = { name: part.name, options: part.options };
    }
    for (const [id, was] of Object.entries(known)) {
      if (!model.parts.some((p) => p.id === id)) {
        if (this.features?.[id] !== true) {
          delete known[id]; // unticked
          continue;
        }
        // Shown as it was and not sent: what the compartment offers is not known now.
        model.parts.push({ id, type: 'zone', control: false, value: null, options: was.options, name: was.name });
      }
    }
    return model;
  }

  /** The tiles the wanted parts make, to tell when they change. */
  #shapeOf(wanted) {
    return wanted.map((p) => (p.type === 'zone' ? `${p.id}:${p.options.join(',')}` : p.id)).join('|');
  }

  #part(id) {
    return this.model.parts.find((p) => p.id === id) ?? null;
  }

  /** Whether the speed part is shown; power then rides on its tile. */
  #speedShown() {
    const part = this.#part('speed');
    return Boolean(part) && partWanted(part, this.features);
  }

  #wanted() {
    const wanted = this.model.parts.filter((p) => partWanted(p, this.features));
    // A zone that can be set shows its temperature on that tile; a second sensor would repeat it.
    const set = new Set(wanted.filter((p) => p.type === 'setpoint').map((p) => p.id.replace('setpoint', 'temperature')));
    return wanted.filter((p) => !set.has(p.id));
  }

  /** The service type and subtype that carry a part; null for a part that rides on another. */
  #home(part) {
    const { Service } = this.hap;
    const fanKind = this.kind === 'airPurifier' ? Service.AirPurifier : Service.Fanv2;
    switch (part.type) {
      case 'power': return this.#speedShown() ? [fanKind, 'main'] : [Service.Switch, 'power'];
      case 'speed': return [fanKind, 'main'];
      case 'clean': return [Service.Switch, 'clean'];
      case 'boost':
      case 'toggle': return [Service.Switch, part.id];
      case 'burner': return [Service.OccupancySensor, part.id];
      case 'timer': return [Service.OccupancySensor, 'timer'];
      case 'airQuality': return [Service.AirQualitySensor, 'air'];
      case 'filter': return [Service.FilterMaintenance, part.id];
      case 'temperature': return [Service.TemperatureSensor, part.id];
      case 'setpoint': return [Service.Thermostat, part.id];
      case 'targetHumidity': return [Service.HumidifierDehumidifier, 'target'];
      case 'humidity': return [Service.HumiditySensor, 'humidity'];
      case 'door': return [Service.ContactSensor, part.id];
      case 'battery': return [Service.Battery, 'battery'];
      case 'running': return [Service.OccupancySensor, 'running'];
      case 'kidsLock': return [Service.LockMechanism, 'kidsLock'];
      case 'alert': return [Service.OccupancySensor, 'alert'];
      default: return null; // energy
    }
  }

  #label(part) {
    const word = part.type === 'filter' ? `${part.name === 'main' ? '' : `${part.name} `}Filter`.replace(/^./, (c) => c.toUpperCase())
      : part.name ?? LABELS[part.id] ?? LABELS[part.type] ?? '';
    return word ? `${this.displayName} ${word}` : this.displayName;
  }

  /**
   * Name a tile after the appliance's name in the plugin settings, as the air conditioners
   * and washers do: a new name there reaches every tile, except one the owner renamed in
   * the Home app, which is left alone.
   */
  #applyName(key, service, name) {
    const { Characteristic } = this.hap;
    const applied = (this.context.appliedNames ??= {});
    if (!service.testCharacteristic(Characteristic.ConfiguredName)) {
      service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    }
    const current = service.getCharacteristic(Characteristic.ConfiguredName).value;
    if (!current || current === applied[key]) {
      service.updateCharacteristic(Characteristic.ConfiguredName, name);
      service.updateCharacteristic(Characteristic.Name, name);
      applied[key] = name;
    }
  }

  #build() {
    const { Service, Characteristic } = this.hap;
    const info = this.accessory.getService(Service.AccessoryInformation);
    info?.setCharacteristic(Characteristic.Manufacturer, 'Samsung')
      .setCharacteristic(Characteristic.Model, String(this.context.model ?? this.model.model ?? 'Appliance').slice(0, 64));

    const wanted = this.#wanted();
    this.shape = this.#shapeOf(wanted);
    const keep = new Set();
    this.services.clear();
    for (const part of wanted) {
      if (part.type === 'zone') {
        // A compartment: a switch for each setting it offers, the one in use on.
        for (const option of part.options) {
          const key = `${part.id}:${option}`;
          const name = `${this.displayName} ${part.name} ${zoneLabel(option)}`;
          const service = this.accessory.getServiceById(Service.Switch, key) ?? this.accessory.addService(Service.Switch, name, key);
          this.#applyName(`${Service.Switch.UUID}:${key}`, service, name);
          keep.add(service);
          this.services.set(key, service);
          service.getCharacteristic(Characteristic.On).onSet((v) => (v ? this.#command(part.id, option) : this.#later()));
        }
        continue;
      }
      const home = this.#home(part);
      if (!home) { continue; }
      const [type, subtype] = home;
      const name = this.#label(part);
      const service = this.accessory.getServiceById(type, subtype) ?? this.accessory.addService(type, name, subtype);
      // Power and speed share one tile: the tile is named once, by whichever comes first.
      if (!keep.has(service)) {
        this.#applyName(`${type.UUID}:${subtype}`, service, name);
      }
      keep.add(service);
      this.services.set(part.id, service);
      this.#wire(part, service);
    }
    for (const service of [...this.accessory.services]) {
      if (service !== info && !keep.has(service)) {
        this.accessory.removeService(service); // a part switched off in the settings, or no longer reported
      }
    }
    // The main tile (the first part: power or speed) is the face of the group in the Home app.
    markPrimary(this.accessory, [...keep][0] ?? null);
    // Power and energy ride on the first tile, for Eve.
    this.energyHost = partWanted({ id: 'energy', type: 'energy' }, this.features) && this.#part('energy')
      ? [...keep][0] ?? null : null;
    for (const C of [this.eve.Consumption, this.eve.TotalConsumption]) {
      for (const service of keep) {
        if (service === this.energyHost && !service.testCharacteristic(C)) {
          service.addOptionalCharacteristic(C);
        } else if (service !== this.energyHost && service.testCharacteristic(C)) {
          service.removeCharacteristic(service.getCharacteristic(C));
        }
      }
    }
  }

  /** Show the appliance's own state again, a moment after a tile was moved that it does not take. */
  #later() {
    setTimeout(() => this.#push(), 300).unref?.();
  }

  #wire(part, service) {
    const { Characteristic } = this.hap;
    const undo = () => { setTimeout(() => this.#push(), 300).unref?.(); };
    switch (part.type) {
      case 'power':
        if (this.#speedShown()) {
          service.getCharacteristic(Characteristic.Active).onSet((v) => this.#command('power', v === 1));
        } else {
          service.getCharacteristic(Characteristic.On).onSet((v) => (part.control ? this.#command('power', Boolean(v)) : undo()));
        }
        break;
      case 'speed': {
        const steps = Math.max(1, part.manual.length);
        service.getCharacteristic(Characteristic.RotationSpeed).setProps({ minValue: 0, maxValue: 100, minStep: Math.round(1000 / steps) / 10 })
          .onSet((v) => this.#setSpeed(Number(v)));
        const target = this.kind === 'airPurifier' ? Characteristic.TargetAirPurifierState : Characteristic.TargetFanState;
        service.getCharacteristic(target).onSet((v) => this.#setAuto(v === 1));
        if (!this.services.has('power')) {
          // Power is switched off in the settings: the tile's own on/off is shown, not obeyed.
          service.getCharacteristic(Characteristic.Active).onSet(undo);
        }
        break;
      }
      case 'clean':
      case 'boost':
      case 'toggle':
        service.getCharacteristic(Characteristic.On).onSet((v) => this.#command(part.id, Boolean(v)));
        break;
      case 'temperature':
        service.getCharacteristic(Characteristic.CurrentTemperature).setProps({ minValue: -60, maxValue: 400, minStep: 0.1 });
        break;
      case 'setpoint': {
        // A refrigerator only cools: the tile offers the temperature and nothing else.
        const cool = Characteristic.TargetHeatingCoolingState.COOL;
        service.getCharacteristic(Characteristic.CurrentTemperature).setProps({ minValue: -60, maxValue: 60, minStep: 0.1 });
        service.getCharacteristic(Characteristic.TargetHeatingCoolingState).setProps({ validValues: [cool] }).onSet(undo);
        service.updateCharacteristic(Characteristic.TargetHeatingCoolingState, cool);
        service.getCharacteristic(Characteristic.TargetTemperature)
          .setProps({ minValue: Math.floor(part.min), maxValue: Math.ceil(part.max), minStep: part.fahrenheit ? 0.5 : 1 })
          .onSet((v) => this.#command(part.id, Number(v)));
        break;
      }
      case 'targetHumidity': {
        const only = Characteristic.TargetHumidifierDehumidifierState.DEHUMIDIFIER;
        service.getCharacteristic(Characteristic.TargetHumidifierDehumidifierState).setProps({ validValues: [only] }).onSet(undo);
        service.updateCharacteristic(Characteristic.TargetHumidifierDehumidifierState, only);
        service.getCharacteristic(Characteristic.RelativeHumidityDehumidifierThreshold).setProps({ minValue: 0, maxValue: 100, minStep: part.step })
          .onSet((v) => this.#command('targetHumidity', Number(v)));
        service.getCharacteristic(Characteristic.Active).onSet((v) => (this.services.has('power') ? this.#command('power', v === 1) : undo()));
        break;
      }
      case 'kidsLock':
        // Read-only: the lock is set on the appliance. Show the truth again.
        service.getCharacteristic(Characteristic.LockTargetState).onSet(undo);
        break;
      default:
    }
  }

  #setSpeed(percent) {
    const part = this.#part('speed');
    if (!part || percent <= 0 || part.manual.length === 0) {
      return undefined; // "0" arrives together with an off command, which the power part carries
    }
    const index = Math.min(part.manual.length - 1, Math.max(0, Math.ceil((percent / 100) * part.manual.length) - 1));
    return this.#command('speed', part.manual[index]);
  }

  #setAuto(auto) {
    const part = this.#part('speed');
    if (!part) { return undefined; }
    if (auto) {
      return part.auto ? this.#command('speed', part.auto) : undefined;
    }
    const manual = part.manual.includes(part.value) ? part.value : (this.lastManual ?? part.manual[0]);
    return manual ? this.#command('speed', manual) : undefined;
  }

  /** Send one command. Done only once the appliance accepted it. */
  async #command(id, value) {
    const part = this.#part(id);
    const { HapStatusError, HAPStatus } = this.hap;
    if (!part || !part.control) {
      setTimeout(() => this.#push(), 300).unref?.();
      return;
    }
    if (!this.link.online) {
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE); // nothing is held or sent
    }
    // Held from the moment it is sent: a reading taken meanwhile does not put the old value back.
    const mine = (this.asked = (this.asked ?? 0) + 1);
    this.pending.set(id, { value, until: Date.now() + HOLD_MS, mine });
    this.#push();
    let late = false;
    const sent = this.link.send(applianceWrites(part, value)).then(() => {
      this.log.debug(`[${this.displayName}] ${id} → ${value} accepted by the appliance.`);
      const held = this.pending.get(id);
      if (held?.mine === mine) { held.until = Date.now() + HOLD_MS; } // counted from the acknowledgement
      const timer = setTimeout(() => this.#push(), HOLD_MS + 200);
      timer.unref?.();
    }, (err) => {
      this.log.warn(`[${this.displayName}] ${id} → ${value} failed: ${err.message}`);
      if (this.pending.get(id)?.mine === mine) { this.pending.delete(id); } // a later value stays held
      setTimeout(() => this.#push(), 300).unref?.();
      if (!late) { throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE); }
    });
    let timer;
    const quick = new Promise((resolve) => { timer = setTimeout(() => resolve('late'), QUICK_REPLY_MS); });
    try {
      if (await Promise.race([sent, quick]) === 'late') { late = true; }
    } finally {
      clearTimeout(timer);
    }
  }

  /** What to show for a part: a command just accepted, until the appliance reports or the hold ends. */
  #shown(part) {
    const held = this.pending.get(part.id);
    if (!held) { return part.value; }
    if (held.value === part.value) {
      this.pending.delete(part.id);
      return part.value;
    }
    if (Date.now() > held.until) {
      this.pending.delete(part.id);
      this.log.warn(`[${this.displayName}] the appliance accepted "${part.id} → ${held.value}" but did not apply it. Showing its real state.`);
      return part.value;
    }
    return held.value;
  }

  #onUpdate(resources) {
    this.model = this.#read(resources);
    this.context.resources = resources;
    if (this.#shapeOf(this.#wanted()) !== this.shape) {
      this.#build(); // the appliance began or stopped reporting something
      this.api.updatePlatformAccessories?.([this.accessory]);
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
    } else if (error?.code === 'helper_down') {
      this.log.debug?.(`[${this.displayName}] not reachable${failureText(error)}.`);
    } else if (error?.code === 'timeout' && error?.stage === 'session') {
      this.log.info(`[${this.displayName}] does not answer${failureText(error)}. It may be switched off at the wall; it connects by itself when it is back.`);
    } else {
      this.log.warn(`[${this.displayName}] not reachable${failureText(error)}. Will keep retrying.`);
    }
    // "No Response" on every tile of the appliance, whatever its kind: each one says so, not only the first.
    const { Characteristic: C, HapStatusError, HAPStatus } = this.hap;
    const lead = { power: this.#speedShown() ? C.Active : C.On, speed: C.Active, clean: C.On, boost: C.On, airQuality: C.AirQuality,
      filter: C.FilterChangeIndication, temperature: C.CurrentTemperature, setpoint: C.CurrentTemperature, targetHumidity: C.Active,
      humidity: C.CurrentRelativeHumidity, door: C.ContactSensorState, battery: C.BatteryLevel, running: C.OccupancyDetected,
      kidsLock: C.LockCurrentState, alert: C.OccupancyDetected, toggle: C.On, burner: C.OccupancyDetected, timer: C.OccupancyDetected };
    const done = new Set();
    for (const part of this.model.parts) {
      if (part.type === 'zone') {
        for (const option of part.options) {
          this.services.get(`${part.id}:${option}`)?.updateCharacteristic(C.On, new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
        }
        continue;
      }
      const service = this.services.get(part.id);
      const characteristic = lead[part.type];
      if (!service || !characteristic || done.has(service)) { continue; } // tiles that share a service are marked once
      done.add(service);
      service.updateCharacteristic(characteristic, new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
    }
  }

  #push() {
    // While the appliance is not reachable, its tiles stay "No Response": no value, old or asked,
    // is put over that until it is back (it is pushed again when it connects).
    if (!this.link.online) {
      return;
    }
    const { Characteristic: C } = this.hap;
    const power = this.#part('power');
    const on = power ? Boolean(this.#shown(power)) : true;
    for (const part of this.model.parts) {
      if (part.type === 'zone') {
        const chosen = this.#shown(part);
        for (const option of part.options) {
          this.services.get(`${part.id}:${option}`)?.updateCharacteristic(C.On, chosen === option);
        }
        continue;
      }
      const service = this.services.get(part.id);
      if (!service) {
        if (part.type === 'energy' && this.energyHost) {
          if (part.value.watts !== null) { this.energyHost.updateCharacteristic(this.eve.Consumption, part.value.watts); }
          if (part.value.kWh !== null) { this.energyHost.updateCharacteristic(this.eve.TotalConsumption, part.value.kWh); }
        }
        continue;
      }
      const value = this.#shown(part);
      switch (part.type) {
        case 'power':
          if (this.#speedShown()) {
            service.updateCharacteristic(C.Active, value ? 1 : 0);
          } else {
            service.updateCharacteristic(C.On, Boolean(value));
          }
          break;
        case 'speed': {
          const purifier = this.kind === 'airPurifier';
          const auto = part.auto !== null && value === part.auto;
          const index = part.manual.indexOf(value);
          if (index >= 0) { this.lastManual = value; }
          service.updateCharacteristic(C.Active, on ? 1 : 0);
          service.updateCharacteristic(purifier ? C.CurrentAirPurifierState : C.CurrentFanState, on ? 2 : 0);
          service.updateCharacteristic(purifier ? C.TargetAirPurifierState : C.TargetFanState, auto ? 1 : 0);
          if (index >= 0) {
            service.updateCharacteristic(C.RotationSpeed, Math.round(((index + 1) / part.manual.length) * 1000) / 10);
          }
          break;
        }
        case 'clean':
        case 'boost':
        case 'toggle':
          service.updateCharacteristic(C.On, Boolean(value));
          break;
        case 'burner':
        case 'timer':
          service.updateCharacteristic(C.OccupancyDetected, value ? 1 : 0);
          break;
        case 'airQuality': {
          const level = value.level ?? (value.pm25 === undefined ? null
            : value.pm25 <= 15 ? 1 : value.pm25 <= 35 ? 2 : value.pm25 <= 75 ? 3 : 4);
          // The appliance grades 1 (clean) to 4; HomeKit 1 (excellent) to 5 (poor).
          service.updateCharacteristic(C.AirQuality, level === null ? 0 : [1, 1, 3, 4, 5][Math.min(4, Math.max(1, level))]);
          if (value.pm25 !== undefined) { service.updateCharacteristic(C.PM2_5Density, Math.min(1000, Math.max(0, value.pm25))); }
          if (value.pm10 !== undefined) { service.updateCharacteristic(C.PM10Density, Math.min(1000, Math.max(0, value.pm10))); }
          break;
        }
        case 'filter':
          service.updateCharacteristic(C.FilterChangeIndication, part.change ? 1 : 0);
          if (value !== null) { service.updateCharacteristic(C.FilterLifeLevel, value); }
          break;
        case 'temperature':
          service.updateCharacteristic(C.CurrentTemperature, Math.min(400, Math.max(-60, value)));
          break;
        case 'setpoint':
          service.updateCharacteristic(C.CurrentTemperature, Math.min(60, Math.max(-60, part.current)));
          service.updateCharacteristic(C.TargetTemperature, Math.min(Math.ceil(part.max), Math.max(Math.floor(part.min), value)));
          service.updateCharacteristic(C.CurrentHeatingCoolingState, C.CurrentHeatingCoolingState.COOL);
          break;
        case 'targetHumidity':
          service.updateCharacteristic(C.Active, on ? 1 : 0);
          service.updateCharacteristic(C.CurrentHumidifierDehumidifierState, on ? 3 : 0);
          service.updateCharacteristic(C.CurrentRelativeHumidity, Math.min(100, Math.max(0, part.current)));
          service.updateCharacteristic(C.RelativeHumidityDehumidifierThreshold, Math.min(100, Math.max(0, value)));
          break;
        case 'humidity':
          service.updateCharacteristic(C.CurrentRelativeHumidity, Math.min(100, Math.max(0, value)));
          break;
        case 'door':
          service.updateCharacteristic(C.ContactSensorState, value ? 1 : 0);
          break;
        case 'battery':
          service.updateCharacteristic(C.BatteryLevel, value);
          service.updateCharacteristic(C.StatusLowBattery, value <= 15 ? 1 : 0);
          break;
        case 'running':
          service.updateCharacteristic(C.OccupancyDetected, value ? 1 : 0);
          break;
        case 'kidsLock': {
          const state = value ? C.LockCurrentState.SECURED : C.LockCurrentState.UNSECURED;
          service.updateCharacteristic(C.LockCurrentState, state);
          service.updateCharacteristic(C.LockTargetState, state);
          break;
        }
        case 'alert':
          if (value.length && !this.alarmed) {
            this.log.warn(`[${this.displayName}] the appliance reports: ${value.join(', ')}`);
          }
          this.alarmed = value.length > 0;
          service.updateCharacteristic(C.OccupancyDetected, this.alarmed ? 1 : 0);
          break;
        default:
      }
    }
  }
}
