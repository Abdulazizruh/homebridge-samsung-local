// The Matter side of the bridge, beside HomeKit.
//
// Every appliance is built once, as HomeKit services. This module shows the same parts over Matter:
// it reads their values, follows their changes, and passes a Matter command to the same setter
// HomeKit uses, so a command is one beep, waits in the same queue and fails the same way. Where
// Matter has more than a HomeKit service can say (an air conditioner's Dry and Fan modes, a TV
// for other systems), the part is built from what the appliance's handler offers for it, through
// the same commands the tiles send. The HomeKit side does not know this exists.

import { UUID_NAMESPACE } from '../settings.js';

/** Eve's power characteristics, by their identifiers (see homekit/eve.js). */
const EVE = {
  power: 'E863F10D-079E-48FF-8F27-9C2605A29F52',
  energy: 'E863F10C-079E-48FF-8F27-9C2605A29F52',
};
/** Matter asks that an energy total is not sent more often than about once a minute. */
const ENERGY_EVERY_MS = 60_000;
/** A registration that fails (the Matter server still starting) is tried again this often. */
const RETRY_MS = 5_000;
const RETRIES = 6;
const PUSH_RETRIES = 3;
/** Matter's thermostat modes. */
export const MODE = { off: 0, auto: 1, cool: 3, heat: 4, fan: 7, dry: 8 };

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const num = (v, fallback = 0) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : fallback);
/** Brightness in percent <-> a Matter level (1 to 254). */
const toLevel = (percent) => clamp(Math.round((num(percent) / 100) * 254), 1, 254);
const fromLevel = (level) => clamp(Math.round((num(level) / 254) * 100), 0, 100);
const hundredths = (n) => Math.round(num(n) * 100);
/** Power (W) and energy (kWh) characteristics, where present, in Matter's units (mW, mWh). */
const electrical = (power, energy) => ({
  ...(power ? { electricalPowerMeasurement: { activePower: Math.round(num(power.value) * 1000) } } : {}),
  ...(energy ? { electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: Math.round(num(energy.value) * 1_000_000) } } } : {}),
});
/** A fan as Matter has it: off, a speed in thirds, or Auto (which has no percentage of its own). */
const fanState = (on, isAuto, percent, hasAuto) => ({
  fanControl: {
    fanMode: !on ? 0 : isAuto ? 5 : percent <= 33 ? 1 : percent <= 66 ? 2 : 3,
    fanModeSequence: hasAuto ? 2 : 0,
    percentSetting: on && isAuto ? null : percent,
    percentCurrent: percent,
  },
});
const MODE_PERCENT = { 1: 33, 2: 66, 3: 100, 4: 100 };

/** HomeKit services that have no place over Matter: shown in HomeKit only. */
const HOMEKIT_ONLY = ['Television', 'TelevisionSpeaker', 'InputSource', 'LockMechanism', 'Battery', 'FilterMaintenance',
  'HumidifierDehumidifier', 'AccessoryInformation', 'Fan', 'HeaterCooler'];
/** Matter's part identifiers take letters, digits, "-" and "_" only. */
const partId = (id) => String(id).replace(/[^A-Za-z0-9_-]/g, '_');
/** After a command, what the appliance now shows is sent this much later (see #handlers). */
const AFTER_COMMAND_MS = 80;

/** A Samsung key for each Matter keypad key a TV remote has (Matter's codes are CEC's). */
const KEYPAD = {
  0: 'KEY_ENTER', 1: 'KEY_UP', 2: 'KEY_DOWN', 3: 'KEY_LEFT', 4: 'KEY_RIGHT', 9: 'KEY_HOME', 10: 'KEY_MENU', 11: 'KEY_MENU',
  13: 'KEY_RETURN', 43: 'KEY_ENTER', 48: 'KEY_CHUP', 49: 'KEY_CHDOWN', 50: 'KEY_PRECH', 52: 'KEY_SOURCE', 53: 'KEY_INFO',
  64: 'KEY_POWER', 65: 'KEY_VOLUP', 66: 'KEY_VOLDOWN', 67: 'KEY_MUTE', 68: 'KEY_PLAY', 69: 'KEY_STOP', 70: 'KEY_PAUSE',
  72: 'KEY_REWIND', 73: 'KEY_FF', 113: 'KEY_BLUE', 114: 'KEY_RED', 115: 'KEY_GREEN', 116: 'KEY_YELLOW',
  ...Object.fromEntries([...Array(10).keys()].map((n) => [32 + n, `KEY_${n}`])), // 32 is 0, 33 to 41 are 1 to 9
};

/**
 * How each HomeKit service is shown over Matter. `kind` picks the device type, `state` gives the
 * clusters from the service's present values, `handlers` take the commands, and `follow` names the
 * characteristics whose changes are passed on. A service with no entry stays in HomeKit only.
 */
function mappers(hap, matter) {
  const { Service: S, Characteristic: C } = hap;
  const T = matter.deviceTypes;
  const val = (service, type, fallback) => (service.testCharacteristic(type) ? service.getCharacteristic(type).value ?? fallback : fallback);
  const has = (service, type) => service.testCharacteristic(type);
  const onOff = (put, type = C.On, on = true, off = false) => ({ on: () => put(type, on), off: () => put(type, off) });

  // Power readings, where the part carries them (the values the Eve app is given in HomeKit).
  // Declaring them is what makes Homebridge add Matter's electrical measurement to the part.
  const reading = (s, id) => s.characteristics.find((c) => c.UUID === id) ?? null;
  const readings = (s) => electrical(reading(s, EVE.power), reading(s, EVE.energy));
  const eveFollowed = (s) => Object.values(EVE).map((id) => reading(s, id)).filter(Boolean);

  const plug = {
    kind: () => T.OnOffOutlet,
    follow: (s) => [s.getCharacteristic(C.On), ...eveFollowed(s)],
    state: (s) => ({ onOff: { onOff: Boolean(val(s, C.On, false)) }, ...readings(s) }),
    handlers: (s, put) => ({ onOff: onOff(put) }),
    metered: true,
  };

  // A washer's cycle tile. Apple Home refuses Matter's water valve, so it is a switch that is on
  // while the cycle runs; a tap goes to the same setter as the tile's, which decides what it does.
  const valve = {
    kind: () => T.OnOffOutlet,
    follow: (s) => [s.getCharacteristic(C.Active), ...(has(s, C.InUse) ? [s.getCharacteristic(C.InUse)] : []), ...eveFollowed(s)],
    state: (s) => ({ onOff: { onOff: Boolean(num(val(s, C.Active, 0))) }, ...readings(s) }),
    handlers: (s, put) => ({ onOff: onOff(put, C.Active, 1, 0) }),
    metered: true,
  };

  const light = {
    kind: (s) => (has(s, C.Brightness) ? T.DimmableLight : T.OnOffLight),
    follow: (s) => [C.On, C.Brightness].filter((type) => has(s, type)).map((type) => s.getCharacteristic(type)),
    state: (s) => {
      const out = { onOff: { onOff: Boolean(val(s, C.On, false)) } };
      if (has(s, C.Brightness)) {
        out.levelControl = { currentLevel: toLevel(val(s, C.Brightness, 100)), minLevel: 1, maxLevel: 254 };
      }
      return out;
    },
    handlers: (s, put) => {
      const out = { onOff: onOff(put) };
      if (has(s, C.Brightness)) {
        const level = async ({ level: wanted }, alsoOn) => {
          await put(C.Brightness, fromLevel(wanted));
          if (alsoOn && !val(s, C.On, false)) {
            await put(C.On, true);
          }
        };
        out.levelControl = { moveToLevel: (a) => level(a ?? {}, false), moveToLevelWithOnOff: (a) => level(a ?? {}, true) };
      }
      return out;
    },
  };

  // A fan, or an air purifier's fan: on and off, its speed, and Auto where it has it.
  const fanLike = (autoType, autoOn) => ({
    kind: () => T.Fan,
    follow: (s) => [C.Active, C.RotationSpeed, autoType].filter((type) => has(s, type)).map((type) => s.getCharacteristic(type)),
    state: (s) => {
      const on = Boolean(num(val(s, C.Active, 0)));
      const auto = has(s, autoType) && num(val(s, autoType, 0)) === autoOn;
      const percent = on ? clamp(Math.round(num(val(s, C.RotationSpeed, 100), 100)), 1, 100) : 0;
      return fanState(on, auto, percent, has(s, autoType));
    },
    handlers: (s, put) => {
      const speed = async (percent) => {
        if (!percent) {
          await put(C.Active, 0);
          return;
        }
        if (!num(val(s, C.Active, 0))) {
          await put(C.Active, 1);
        }
        if (has(s, C.RotationSpeed)) {
          await put(C.RotationSpeed, clamp(Math.round(percent), 1, 100));
        }
      };
      return {
        fanControl: {
          percentSettingChange: ({ percentSetting }) => (percentSetting === null ? undefined : speed(num(percentSetting))),
          fanModeChange: async ({ fanMode }) => {
            if (fanMode === 5 && has(s, autoType)) {
              if (!num(val(s, C.Active, 0))) {
                await put(C.Active, 1);
              }
              await put(autoType, autoOn);
              return;
            }
            await speed(fanMode === 0 ? 0 : MODE_PERCENT[fanMode] ?? 100);
          },
        },
      };
    },
  });

  // HomeKit's air quality runs 1 (excellent) to 5 (poor); Matter's 1 (good) to 6 (extremely poor).
  const air = (q) => ({ 0: 0, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5 }[num(q, 0)] ?? 0);
  const sensor = (kind, follow, state) => ({ kind: () => kind, follow, state, handlers: () => ({}) });
  return new Map([
    [S.Outlet.UUID, plug],
    [S.Switch.UUID, plug],
    [S.Valve.UUID, valve],
    [S.Lightbulb.UUID, light],
    [S.Fanv2.UUID, fanLike(C.TargetFanState, 1)],
    [S.AirPurifier.UUID, fanLike(C.TargetAirPurifierState, 1)],
    // Matter's contact is true when closed; HomeKit's 0 is "contact detected", also closed.
    [S.ContactSensor.UUID, sensor(T.ContactSensor, [C.ContactSensorState], (s) => ({ booleanState: { stateValue: num(val(s, C.ContactSensorState, 0)) === 0 } }))],
    [S.OccupancySensor.UUID, sensor(T.MotionSensor, [C.OccupancyDetected], (s) => ({ occupancySensing: { occupancy: { occupied: num(val(s, C.OccupancyDetected, 0)) === 1 } } }))],
    [S.MotionSensor.UUID, sensor(T.MotionSensor, [C.MotionDetected], (s) => ({ occupancySensing: { occupancy: { occupied: Boolean(val(s, C.MotionDetected, false)) } } }))],
    // A refrigerator's zone: its temperature. Setting it has no type over Matter here, and stays in HomeKit.
    [S.Thermostat.UUID, sensor(T.TemperatureSensor, [C.CurrentTemperature], (s) => ({ temperatureMeasurement: { measuredValue: hundredths(val(s, C.CurrentTemperature, 0)) } }))],
    [S.TemperatureSensor.UUID, sensor(T.TemperatureSensor, [C.CurrentTemperature], (s) => ({ temperatureMeasurement: { measuredValue: hundredths(val(s, C.CurrentTemperature, 0)) } }))],
    [S.HumiditySensor.UUID, sensor(T.HumiditySensor, [C.CurrentRelativeHumidity], (s) => ({ relativeHumidityMeasurement: { measuredValue: clamp(hundredths(val(s, C.CurrentRelativeHumidity, 0)), 0, 10000) } }))],
    [S.AirQualitySensor.UUID, sensor(T.AirQualitySensor, [C.AirQuality], (s) => ({ airQuality: { airQuality: air(val(s, C.AirQuality, 0)) } }))],
  ]);
}

/**
 * The parts of an air conditioner that come from its handler rather than from one HomeKit service:
 * the unit as a thermostat (Off, Cool, Heat, Auto, and Dry and Fan for systems that show them), its
 * fan, and its up-and-down swing. `ac` is what AcAccessory.matter offers.
 */
export function acParts(matter, ac, name) {
  const T = matter.deviceTypes;
  const parts = [];
  const sup = ac.supports();
  if (!sup) {
    return parts;
  }
  const modes = sup.modes ?? {};
  const heat = Boolean(modes.heat);
  const cool = Boolean(modes.cool) || !heat;
  // Auto as the standard has it: a heating and a cooling setpoint with no gap between them, both
  // the unit's one temperature. A unit that has Auto is given both.
  const both = (heat && cool) || (cool && Boolean(modes.auto));
  const range = sup.temperatureRange ?? { min: 16, max: 30 };
  const limits = (side) => ({
    [`min${side}SetpointLimit`]: hundredths(range.min), [`max${side}SetpointLimit`]: hundredths(range.max),
    [`absMin${side}SetpointLimit`]: hundredths(range.min), [`absMax${side}SetpointLimit`]: hundredths(range.max),
  });
  // The step of the HomeKit dial: the owner's choice in the settings, else the unit's own, 0.5 in Fahrenheit.
  // The Home app moves a Matter dial half a degree a press: the value goes on the HomeKit dial's
  // step in the direction it moved, so each press up or down is one step of the unit, as in HomeKit
  // (rounding 22.5 back up to 23 would leave a unit of whole degrees unable to go down).
  // The other setpoint follows with the same value (Auto keeps the two together): it is the same
  // press, and takes the same step, not a second one.
  let last = null;
  const onStep = (celsius, which) => {
    if (last && last.which !== which && last.raw === celsius && Date.now() - last.at < 1500) {
      const { out } = last;
      last = null; // one follower per press: the next value is a press of its own
      return out;
    }
    const out = stepped(celsius);
    last = { which, raw: celsius, out, at: Date.now() };
    return out;
  };
  const stepped = (celsius) => {
    const step = Number(ac.step?.()) > 0 ? Number(ac.step()) : 1;
    const now = Number(ac.state?.()?.targetTemperature);
    const units = celsius / step;
    const near = Math.round(units);
    let n = near;
    if (Number.isFinite(now) && Math.abs(units - near) > 1e-6) {
      n = celsius > now ? Math.ceil(units) : celsius < now ? Math.floor(units) : near;
    }
    return clamp(Math.round(n * step * 100) / 100, range.min, range.max);
  };
  // A room air conditioner, as Matter has one (and as homebridge-sensibo-easy shows its units): the
  // Home app draws it as an air conditioner with its temperature. Its fan speed is part of it.
  const R = matter.deviceRequirements?.RoomAirConditioner;
  const withFan = Boolean(sup.fan);
  const fanAuto = withFan && sup.fan.speeds?.auto !== undefined;
  const features = [cool && 'Cooling', (heat || both) && 'Heating', both && 'AutoMode'].filter(Boolean);
  let type = T.RoomAirConditioner ?? T.Thermostat;
  if (T.RoomAirConditioner && R?.ThermostatServer) {
    const servers = [R.ThermostatServer.with(...features)];
    if (withFan && R.FanControlServer) {
      servers.push(fanAuto ? R.FanControlServer.with('Auto') : R.FanControlServer);
    }
    type = type.with(...servers);
  }
  parts.push({
    id: 'climate',
    name,
    type,
    state: () => {
      const st = ac.state();
      if (!st) {
        return null;
      }
      const target = hundredths(clamp(num(st.targetTemperature, range.min), range.min, range.max));
      const out = {
        systemMode: !st.power ? MODE.off : MODE[st.mode] ?? (cool ? MODE.cool : MODE.heat),
        controlSequenceOfOperation: both ? 4 : heat ? 2 : 0,
      };
      // The room temperature, given both ways: Homebridge copies the first into the second for an
      // accessory of its own, and not for a part held inside one.
      const room = st.currentTemperature === null || st.currentTemperature === undefined ? null : hundredths(st.currentTemperature);
      Object.assign(out, { externalMeasuredIndoorTemperature: room, localTemperature: room });
      if (cool) {
        Object.assign(out, { occupiedCoolingSetpoint: target, ...limits('Cool') });
      }
      if (heat || both) {
        Object.assign(out, { occupiedHeatingSetpoint: target, ...limits('Heat') });
      }
      if (both) {
        out.minSetpointDeadBand = 0;
      }
      // What the unit is doing, as the HomeKit tile shows it: Apple Home colours the tile by it
      // (blue cooling, orange heating), and leaves it plain when it is idle.
      const doing = !st.power || st.mode === 'fan' ? (st.power ? 'fan' : null)
        : st.mode === 'heat' ? 'heat'
          : st.mode === 'cool' || st.mode === 'dry' ? 'cool'
            : st.currentTemperature === null || st.currentTemperature === undefined || st.targetTemperature === null ? null
              : st.currentTemperature > st.targetTemperature ? 'cool' : st.currentTemperature < st.targetTemperature ? 'heat' : null;
      out.thermostatRunningState = { heat: doing === 'heat', cool: doing === 'cool', fan: Boolean(st.power) };
      if (both) {
        out.thermostatRunningMode = doing === 'cool' ? 3 : doing === 'heat' ? 4 : 0;
      }
      return {
        onOff: { onOff: st.power === true },
        thermostat: out,
        ...(withFan ? fanState(Boolean(st.power), st.fan === 'auto', st.power ? ac.percent(st) : 0, fanAuto) : {}),
      };
    },
    handlers: {
      // On comes back in the mode the unit was left in, as from its own remote; off is off.
      onOff: {
        on: () => ac.setPower(true),
        off: () => ac.setPower(false),
      },
      ...(withFan ? {
        fanControl: {
          // 0 is Auto, as on the fan tile: the fan never switches the unit off.
          percentSettingChange: ({ percentSetting }) => (percentSetting === null ? undefined : ac.setFan(num(percentSetting))),
          fanModeChange: ({ fanMode }) => (fanMode === 0 ? undefined : ac.setFan(fanMode === 5 ? 0 : MODE_PERCENT[fanMode] ?? 100)),
        },
      } : {}),
      thermostat: {
        systemModeChange: async ({ systemMode }) => {
          const mode = Object.keys(MODE).find((k) => MODE[k] === systemMode);
          if (!mode || (mode !== 'off' && !modes[mode])) {
            throw new Error('This air conditioner does not have that mode.');
          }
          await ac.setMode(mode);
        },
        // Both setpoints are the unit's one temperature: whichever moved is taken, once, on the
        // step the HomeKit dial uses. The Home app moves a Matter dial by half a degree: a unit
        // that takes whole degrees is sent the nearest one, and both setpoints show it after.
        occupiedCoolingSetpointChange: ({ occupiedCoolingSetpoint }) => ac.setTarget(onStep(num(occupiedCoolingSetpoint) / 100, 'cool')),
        ...(heat || both ? { occupiedHeatingSetpointChange: ({ occupiedHeatingSetpoint }) => ac.setTarget(onStep(num(occupiedHeatingSetpoint) / 100, 'heat')) } : {}),
      },
    },
  });
  if (ac.verticalSwing()) {
    parts.push({
      id: 'swing',
      name: `${name} Swing`.slice(0, 32),
      type: T.OnOffOutlet,
      state: () => {
        const st = ac.state();
        return st ? { onOff: { onOff: st.swing === 'vertical' || st.swing === 'both' } } : null;
      },
      handlers: { onOff: { on: () => ac.setSwing('vertical', true), off: () => ac.setSwing('vertical', false) } },
    });
  }
  return parts;
}

/**
 * A TV for the systems that have a TV over Matter (Google Home, Alexa, SmartThings, Home
 * Assistant): a player with power, play and pause and the remote's keys, and a speaker with the
 * volume and mute. Apple Home has no TV over Matter; its TV stays the HomeKit tile.
 * `tv` is what TvAccessory.matter offers.
 */
export function tvParts(matter, tv, name) {
  const T = matter.deviceTypes;
  const key = (code, label) => tv.press(code, label);
  const step = (code) => () => key(code, 'media key');
  return [
    {
      id: 'player',
      name,
      type: T.MediaPlayer,
      // What is on the screen is not known: a TV that is on is taken as playing.
      state: () => ({ onOff: { onOff: tv.on() }, mediaPlayback: { currentState: tv.on() ? 0 : 2 } }),
      handlers: {
        onOff: { on: () => tv.power(true), off: () => tv.power(false) },
        mediaPlayback: {
          play: step('KEY_PLAY'), pause: step('KEY_PAUSE'), stop: step('KEY_STOP'),
          previous: step('KEY_REWIND'), next: step('KEY_FF'), startOver: step('KEY_REWIND'),
          skipBackward: step('KEY_REWIND'), skipForward: step('KEY_FF'),
        },
        keypadInput: {
          sendKey: async ({ keyCode }) => {
            const code = KEYPAD[keyCode];
            if (!code) {
              throw new Error('This key is not on the TV remote.');
            }
            if (code === 'KEY_POWER') {
              await tv.power(!tv.on());
              return;
            }
            await key(code, 'remote key');
          },
        },
      },
    },
    {
      id: 'speaker',
      name: `${name} Speaker`.slice(0, 32),
      type: T.Speaker,
      state: () => ({
        onOff: { onOff: !tv.muted() },
        levelControl: { currentLevel: toLevel(tv.volume() ?? 0), minLevel: 1, maxLevel: 254 },
      }),
      handlers: {
        onOff: { on: () => tv.mute(false), off: () => tv.mute(true) },
        levelControl: {
          moveToLevel: ({ level }) => tv.setVolume(fromLevel(level)),
          moveToLevelWithOnOff: ({ level }) => tv.setVolume(fromLevel(level)),
        },
      },
    },
  ];
}

/**
 * A robot vacuum as Matter has it: idle or cleaning, and where it is. Its HomeKit side is one
 * switch (on starts a run, off sends it back to its station); the same setter is used here.
 */
function vacuum(matter, hap, service, put) {
  const T = matter.deviceTypes;
  const C = hap.Characteristic;
  const on = () => Boolean(service.getCharacteristic(C.On).value);
  return {
    type: T.RoboticVacuumCleaner,
    follow: () => [service.getCharacteristic(C.On)],
    state: () => ({
      rvcRunMode: {
        supportedModes: [
          { label: 'Idle', mode: 0, modeTags: [{ value: 0x4000 }] },
          { label: 'Cleaning', mode: 1, modeTags: [{ value: 0x4001 }] },
        ],
        currentMode: on() ? 1 : 0,
      },
      rvcOperationalState: {
        operationalStateList: [0, 1, 2, 3, 0x40, 0x41, 0x42].map((operationalStateId) => ({ operationalStateId })),
        operationalState: on() ? 1 : 0x42,
        operationalError: { errorStateId: 0 },
      },
    }),
    handlers: {
      rvcRunMode: { changeToMode: ({ newMode }) => put(C.On, newMode === 1) },
      rvcOperationalState: {
        resume: () => put(C.On, true),
        goHome: () => put(C.On, false),
        pause: () => { throw new Error('This robot has no pause: send it back to its station instead.'); },
      },
    },
  };
}

/** Whether a change carries a value other than the one in `text` (what is being written), for the same attribute. */
function differs(args, text) {
  let written;
  try {
    written = JSON.parse(text ?? '{}');
  } catch {
    return false;
  }
  return Object.entries(args ?? {}).some(([key, value]) => key in written && JSON.stringify(written[key]) !== JSON.stringify(value));
}

export class MatterSide {
  /**
   * @param {object} options
   * @param {import('homebridge').API} options.api
   * @param {import('homebridge').Logging} options.log
   * @param {string} options.plugin plugin identifier
   * @param {string} options.platform platform name
   */
  constructor({ api, log, plugin, platform, retryMs = RETRY_MS }) {
    this.api = api;
    this.matter = api.matter;
    this.log = log;
    this.plugin = plugin;
    this.platform = platform;
    this.retryMs = retryMs;
    this.maps = mappers(api.hap, api.matter);
    /** uuid -> what is registered in this run: { kind, targets } (targets are swapped on a reopen). */
    this.live = new Map();
    /** uuid -> accessory kept by Homebridge from an earlier run. */
    this.kept = new Map();
    /** key -> the uuids shown for it, with what undoes their listeners. */
    this.shown = new Map();
    this.tries = new Map();
    this.timers = new Set();
    this.stopped = false;
  }

  /** Homebridge hands back what it kept; it is registered again (handlers are not kept) or swept. */
  configure(accessory) {
    this.kept.set(accessory.UUID, accessory);
  }

  uuid(key, part) {
    return this.api.hap.uuid.generate(`${UUID_NAMESPACE}${key}:matter:${part}`);
  }

  /** Where a part is over Matter: its accessory, and the part inside it when held in one. */
  where(key, part) {
    return this.shown.get(key)?.places.get(part) ?? null;
  }

  /**
   * Shows one HomeKit accessory over Matter as HomeKit shows it: its parts held in one accessory
   * (`group`), or one Matter accessory for each part.
   * @param {string} key one name for this accessory, kept between starts
   * @param {object|null} what null takes it off Matter:
   *   name, accessory, online(), group, parts (built by the caller, as acParts), skip(service),
   *   whole (always one accessory, whatever `group` says)
   */
  async show(key, what) {
    this.release(key);
    if (this.stopped || !what) {
      return;
    }
    const { Characteristic: C, Service: S, CharacteristicEventTypes: E } = this.api.hap;
    const hap = this.api.hap;
    const undo = [];
    const items = [];
    const typeName = (service) => Object.keys(S).find((k) => S[k]?.UUID === service.UUID);
    const meteredServices = new Set();
    for (const service of what.accessory?.services ?? []) {
      if (!service.subtype || HOMEKIT_ONLY.includes(typeName(service)) || what.skip?.(service)) {
        continue;
      }
      const put = async (characteristic, value) => {
        if (!what.online()) {
          throw new Error(`${what.name} is not reachable.`);
        }
        const c = service.getCharacteristic(characteristic);
        try {
          // The same setter HomeKit uses, so a refusal is known here.
          await (c.handleSetRequest ? c.handleSetRequest(value) : c.setValue(value));
        } catch {
          throw new Error(`${what.name} did not take the command.`);
        }
      };
      const named = service.testCharacteristic(C.ConfiguredName) ? service.getCharacteristic(C.ConfiguredName).value : service.testCharacteristic(C.Name) ? service.getCharacteristic(C.Name).value : null;
      const name = String(named || what.name).slice(0, 32);
      if (what.accessory.context?.kind === 'robotVacuum' && service.UUID === S.Switch.UUID && service.subtype === 'clean') {
        const v = vacuum(this.matter, hap, service, put);
        items.push({ id: service.subtype, name, type: v.type, target: { handlers: v.handlers, state: v.state }, follow: v.follow });
        continue;
      }
      const map = this.maps.get(service.UUID);
      if (!map) {
        continue;
      }
      if (map.metered) {
        meteredServices.add(service);
      }
      items.push({
        id: service.subtype,
        name,
        type: map.kind(service),
        target: { handlers: map.handlers(service, put), state: () => map.state(service) },
        follow: () => (typeof map.follow === 'function' ? map.follow(service)
          : map.follow.filter((type) => service.testCharacteristic(type)).map((type) => service.getCharacteristic(type))),
      });
    }
    // Power readings held by a part that has no switch of its own (an air conditioner's main
    // tile): an electrical sensor beside the other parts.
    const meter = (what.accessory?.services ?? []).find((s) => !meteredServices.has(s) && s.characteristics.some((c) => c.UUID === EVE.power || c.UUID === EVE.energy));
    if (meter) {
      const of = (id) => meter.characteristics.find((c) => c.UUID === id) ?? null;
      items.push({
        id: 'power',
        name: `${what.name} Power`.slice(0, 32),
        type: this.matter.deviceTypes.ElectricalSensor,
        target: {
          handlers: {},
          state: () => electrical(of(EVE.power), of(EVE.energy)),
        },
        follow: () => [of(EVE.power), of(EVE.energy)].filter(Boolean),
      });
    }
    // Parts built by the caller (an air conditioner's climate, a TV's player) come first.
    const extra = (what.parts ?? []).map((p) => ({ id: p.id, name: p.name, type: p.type, target: { handlers: this.#guard(what, p.handlers), state: p.state }, follow: p.follow ?? (() => []) }));
    items.unshift(...extra);
    if (!items.length) {
      return;
    }
    // An air conditioner's climate is a room air conditioner, first, with its fan inside it: Apple
    // Home draws the accessory by it, and its switches and readings are parts beside it, by name.
    const whole = what.whole === true || (what.group === true && items.length > 1);
    const groups = whole ? [{ items, whole: true }] : items.map((i) => ({ items: [i], whole: false }));
    const info = what.accessory?.getService(S.AccessoryInformation);
    const common = {
      manufacturer: 'Samsung',
      model: String(info?.getCharacteristic(C.Model).value || what.model || 'Samsung appliance').slice(0, 32),
    };
    const uuids = [];
    const fresh = [];
    const places = new Map();
    const tells = [];
    for (const { items: group, whole } of groups) {
      // The identity of a whole carries its shape, because a controller that meets the same
      // identity with other parts keeps a broken record of it; another shape is another accessory.
      const shape = group.map((i) => `${i.id}=${i.type?.deviceType ?? i.type?.name ?? ''}`).join(',');
      const uuid = whole ? this.uuid(key, `whole:${shape}`) : this.uuid(key, group[0].id);
      const kind = whole ? shape : group[0].type;
      const before = this.live.get(uuid);
      if (before && before.kind !== kind) {
        await this.#unregister([uuid]); // another kind now: a new endpoint
      }
      const targets = new Map(group.map((i) => [whole ? partId(i.id) : '', i.target]));
      group.forEach((i) => places.set(i.id, whole ? { uuid, partId: partId(i.id) } : { uuid }));
      if (this.live.has(uuid)) {
        this.live.get(uuid).targets = targets;
      } else {
        this.live.set(uuid, { kind, targets });
        const first = (t) => t.state() ?? {};
        fresh.push(whole
          ? {
              ...common,
              UUID: uuid,
              displayName: String(what.name).slice(0, 32),
              deviceType: this.matter.deviceTypes.BridgedNode,
              serialNumber: String(key).slice(-32),
              context: { key, whole: true },
              parts: group.map((i) => ({
                id: partId(i.id),
                displayName: i.name,
                deviceType: i.type,
                clusters: first(i.target),
                handlers: this.#handlers(uuid, partId(i.id), i.target.handlers),
              })),
            }
          : {
              ...common,
              UUID: uuid,
              displayName: group[0].name,
              deviceType: group[0].type,
              serialNumber: String(`${key}-${group[0].id}`).slice(-32),
              context: { key, part: group[0].id },
              clusters: first(group[0].target),
              handlers: this.#handlers(uuid, '', group[0].target.handlers),
            });
      }
      uuids.push(uuid);
      // What the appliance reports reaches the HomeKit values first; their changes are passed on.
      let queued = false;
      const tell = () => {
        if (queued) {
          return;
        }
        queued = true;
        queueMicrotask(() => {
          queued = false;
          this.#push(uuid).catch(() => {});
        });
      };
      tells.push(tell);
      for (const item of group) {
        for (const c of item.follow()) {
          c.on(E.CHANGE, tell);
          undo.push(() => c.removeListener(E.CHANGE, tell));
        }
      }
    }
    this.shown.set(key, { uuids, undo, places, tells, online: what.online });
    if (fresh.length) {
      try {
        await this.matter.registerPlatformAccessories(this.plugin, this.platform, fresh);
        // Homebridge writes a refusal in its log and carries on: asked here whether each one is there.
        const missing = await this.#missing(fresh);
        if (missing.length) {
          await this.#unregister(missing.map((a) => a.UUID));
          throw new Error(`the Matter server did not take ${missing.map((a) => `"${a.displayName}"`).join(', ')} (its reason is in the log above).`);
        }
        fresh.forEach((a) => this.kept.delete(a.UUID));
        const held = groups.find((g) => g.whole && g.items.length > 1);
        if (held && fresh.some((a) => a.UUID === (held.uuid ?? fresh[0].UUID))) {
          this.log.info(`[${what.name}] shown over Matter as one accessory holding its ${held.items.length} parts (${held.items.map((i) => i.name).join(', ')}).`);
        }
      } catch (err) {
        fresh.forEach((a) => this.live.delete(a.UUID));
        // Stopped, or taken back, while it was being shown (the bridge restarted a moment after it
        // started): what was registered is gone because it was asked to go. Nothing failed.
        if (this.stopped || this.shown.get(key)?.uuids !== uuids) {
          return;
        }
        // The bridge's Matter server may still be starting: tried again a few times, quietly.
        const tries = (this.tries.get(key) ?? 0) + 1;
        if (tries <= RETRIES && !this.stopped) {
          this.tries.set(key, tries);
          const timer = setTimeout(() => {
            this.timers.delete(timer);
            if (this.shown.has(key)) {
              this.show(key, what).catch(() => {});
            }
          }, this.retryMs);
          timer.unref?.();
          this.timers.add(timer);
          return;
        }
        this.log.warn(`[${what.name}] could not be shown over Matter: ${err.message} HomeKit is not affected.`);
        return;
      }
      this.tries.delete(key);
    }
    // Kept from an earlier run or shown a moment ago: brought to the present values.
    await Promise.all(uuids.map((uuid) => this.#push(uuid, true).catch(() => {})));
  }

  /** Of what was just registered, what the Matter server does not hold (it refused it). */
  async #missing(fresh) {
    if (typeof this.matter.getAccessoryState !== 'function') {
      return [];
    }
    const out = [];
    for (const accessory of fresh) {
      const part = accessory.parts?.[0];
      const cluster = Object.keys((part ?? accessory).clusters ?? {})[0];
      if (!cluster) {
        continue;
      }
      try {
        if ((await this.matter.getAccessoryState(accessory.UUID, cluster, part?.id)) === undefined) {
          out.push(accessory);
        }
      } catch {
        out.push(accessory);
      }
    }
    return out;
  }

  /** Commands for parts built by the caller: refused at once while the appliance is away. */
  #guard(what, handlers) {
    const out = {};
    for (const [cluster, commands] of Object.entries(handlers ?? {})) {
      out[cluster] = {};
      for (const [name, run] of Object.entries(commands)) {
        out[cluster][name] = async (args) => {
          if (!what.online()) {
            throw new Error(`${what.name} is not reachable.`);
          }
          try {
            return await run(args ?? {});
          } catch (err) {
            throw new Error(err?.message && !/^HapStatusError|^-?\d+$/.test(err.message) ? err.message : `${what.name} did not take the command.`);
          }
        };
      }
    }
    return out;
  }

  /** The appliance read something new: what changed is sent (parts built by the caller have no HomeKit value to follow). */
  touch(key) {
    this.shown.get(key)?.tells.forEach((tell) => tell());
  }

  /**
   * The settings page's "Refresh the Home app", over Matter: every accessory's configuration version
   * goes up (the Matter way of telling a controller an accessory changed and is to be read again), and
   * its present values are written again. Nothing is registered again: identities, rooms and
   * automations stay. Returns how many accessories took it.
   */
  async refresh() {
    let took = 0;
    for (const uuid of [...this.live.keys()]) {
      if (this.stopped) {
        break;
      }
      try {
        const before = Number(this.matter.getAccessoryState?.(uuid, 'bridgedDeviceBasicInformation')?.configurationVersion);
        await this.matter.updateAccessoryState(uuid, 'bridgedDeviceBasicInformation', { configurationVersion: (Number.isFinite(before) && before > 0 ? before : 1) + 1 });
        took += 1;
      } catch (err) {
        this.log.debug?.(`Matter configuration version not raised: ${err.message}`);
      }
      await this.#push(uuid, true).catch(() => {});
    }
    return took;
  }

  /** Reachable or not, as Apple Home shows "No Response" for HomeKit. */
  async reachable(key, yes) {
    const shown = this.shown.get(key);
    if (!shown || this.stopped) {
      return;
    }
    for (const uuid of shown.uuids) {
      const entry = this.live.get(uuid);
      if (!entry || entry.reachable === yes) {
        continue;
      }
      try {
        await this.matter.updateAccessoryState(uuid, 'bridgedDeviceBasicInformation', { reachable: Boolean(yes) });
        entry.reachable = yes; // only once it is taken: asked before the accessory is registered, it is asked again after
      } catch (err) {
        this.log.debug?.(`Matter reachability not updated: ${err.message}`);
        // Asked before the accessory was ready, or a passing fault: asked again shortly, once.
        if (!entry.reachRetry && !this.stopped) {
          entry.reachRetry = setTimeout(() => {
            this.timers.delete(entry.reachRetry);
            entry.reachRetry = null;
            const now = this.shown.get(key);
            if (now) { this.reachable(key, Boolean(now.online())).catch(() => {}); }
          }, this.retryMs / 2);
          entry.reachRetry.unref?.();
          this.timers.add(entry.reachRetry);
        }
      }
    }
    if (yes) {
      this.touch(key);
    }
  }

  /** One set of handlers for the life of the endpoint; they call whatever is behind it now. */
  #handlers(uuid, part, shape) {
    const out = {};
    for (const [cluster, commands] of Object.entries(shape)) {
      out[cluster] = {};
      for (const name of Object.keys(commands)) {
        out[cluster][name] = async (args) => {
          const entry = this.live.get(uuid);
          const now = entry?.targets?.get(part)?.handlers?.[cluster]?.[name];
          if (!now || this.stopped) {
            throw new Error('The appliance is not open.');
          }
          // What this side writes to show the appliance's state is not a command. The Matter server
          // passes such a write on as a change, and adds changes of its own to it (a fan's mode sets
          // its percentage): while this part's cluster is being written, none of them is sent back.
          const echo = entry.pushing?.get(`${part}/${cluster}`) && name.endsWith('Change');
          if (echo && differs(args, entry.sent?.[`${part}/${cluster}`]) && cluster !== 'fanControl') {
            // Another value than the one being written, in that moment: a controller's command (the
            // server changes no thermostat or switch value of its own), so it is carried out below.
          } else if (echo) {
            // On a fan the server sets values of its own (its mode sets its percentage): those are
            // not sent, and the appliance's state is written again over them.
            if (differs(args, entry.sent?.[`${part}/${cluster}`])) {
              this.#rewrite(uuid, entry, `${part}/${cluster}`);
            }
            return undefined;
          }
          // While the Matter server carries out a command it holds the part's state: nothing is
          // written to it from here until the command is done, then what the appliance shows is sent.
          entry.busy = (entry.busy ?? 0) + 1;
          try {
            return await now(args ?? {});
          } finally {
            const timer = setTimeout(() => {
              this.timers.delete(timer);
              entry.busy -= 1;
              if (!entry.busy && entry.late) {
                entry.late = false;
                this.#push(uuid, true).catch(() => {});
              } else if (!entry.busy) {
                // What the controller wrote stays in the Matter server until written over: the
                // part's state is written again, so a value the appliance did not take (half a
                // degree on a unit of whole degrees) goes back to what the appliance has.
                delete entry.sent?.[`${part}/${cluster}`];
                this.#push(uuid).catch(() => {});
              }
            }, AFTER_COMMAND_MS);
            timer.unref?.();
            this.timers.add(timer);
          }
        };
      }
    }
    return out;
  }

  /** Writes one part's cluster again shortly, once the write under way is done. */
  #rewrite(uuid, entry, k) {
    (entry.rewrite ??= new Set()).add(k);
    if (entry.rewriteTimer || this.stopped) {
      return;
    }
    entry.rewriteTimer = setTimeout(() => {
      this.timers.delete(entry.rewriteTimer);
      entry.rewriteTimer = null;
      for (const key of entry.rewrite) {
        delete entry.sent?.[key];
      }
      entry.rewrite.clear();
      this.#push(uuid).catch(() => {});
    }, AFTER_COMMAND_MS);
    entry.rewriteTimer.unref?.();
    this.timers.add(entry.rewriteTimer);
  }

  /** Sends what changed since the last time (everything when `all`). */
  async #push(uuid, all = false) {
    const entry = this.live.get(uuid);
    if (!entry?.targets || this.stopped) {
      return;
    }
    if (entry.busy) {
      entry.late = true; // sent in full once the command is done
      return;
    }
    entry.sent = all ? {} : entry.sent ?? {};
    entry.energyAt ??= {};
    for (const [part, target] of entry.targets) {
      let state;
      try {
        state = target.state();
      } catch {
        state = null; // the appliance is away: what was last sent stays
      }
      for (const [cluster, attributes] of Object.entries(state ?? {})) {
        const k = `${part}/${cluster}`;
        const text = JSON.stringify(attributes);
        if (entry.sent[k] === text) {
          continue;
        }
        if (cluster === 'electricalEnergyMeasurement') {
          if (!all && Date.now() - (entry.energyAt[part] ?? 0) < ENERGY_EVERY_MS) {
            continue; // the next change carries it
          }
          entry.energyAt[part] = Date.now();
        }
        entry.pushing ??= new Map();
        entry.pushing.set(k, (entry.pushing.get(k) ?? 0) + 1);
        entry.sent[k] = text; // a change arriving while this one is written is compared with it
        try {
          await this.matter.updateAccessoryState(uuid, cluster, attributes, part || undefined);
          entry.failed = 0;
        } catch (err) {
          // Not taken: not counted as sent, so the same reading is written again, a few times.
          if (entry.sent[k] === text) {
            delete entry.sent[k];
          }
          if (cluster === 'electricalEnergyMeasurement') {
            entry.energyAt[part] = 0;
          }
          this.log.debug?.(`Matter state not updated (${cluster}): ${err.message}`);
          this.#again(uuid, entry);
        } finally {
          entry.pushing.set(k, entry.pushing.get(k) - 1);
        }
      }
    }
  }

  /** A state the Matter server did not take is written again shortly, three times at most in a row. */
  #again(uuid, entry) {
    entry.failed = (entry.failed ?? 0) + 1;
    if (entry.failed > PUSH_RETRIES || entry.retry || this.stopped) {
      return;
    }
    entry.retry = setTimeout(() => {
      this.timers.delete(entry.retry);
      entry.retry = null;
      this.#push(uuid).catch(() => {});
    }, this.retryMs / 2);
    entry.retry.unref?.();
    this.timers.add(entry.retry);
  }

  /** Closed (to be opened again, or for good): its listeners go, its endpoints stay. */
  release(key) {
    const shown = this.shown.get(key);
    if (!shown) {
      return;
    }
    shown.undo.forEach((off) => off());
    shown.uuids.forEach((uuid) => { const e = this.live.get(uuid); if (e) { e.targets = null; } });
    this.shown.delete(key);
  }

  async #unregister(uuids) {
    const list = uuids.filter((uuid) => this.live.has(uuid) || this.kept.has(uuid));
    if (!list.length) {
      return;
    }
    list.forEach((uuid) => { this.live.delete(uuid); this.kept.delete(uuid); });
    try {
      await this.matter.unregisterPlatformAccessories(this.plugin, this.platform, list.map((UUID) => ({ UUID, uuid: UUID })));
    } catch (err) {
      this.log.debug?.(`Matter accessory not removed: ${err.message}`);
    }
  }

  /** Whatever is registered, now or from an earlier run, and belongs to nothing shown or expected: removed. */
  async sweep(protect = () => false) {
    const wanted = new Set([...this.shown.values()].flatMap((s) => s.uuids));
    // What was kept for an appliance that is still expected (not heard from yet in this run) stays:
    // taken away and added again, it would lose its room and automations in the other app.
    const waiting = (uuid) => { const key = this.kept.get(uuid)?.context?.key; return Boolean(key) && protect(String(key)); };
    const gone = [...new Set([...this.live.keys(), ...this.kept.keys()])].filter((uuid) => !wanted.has(uuid) && !waiting(uuid));
    await this.#unregister(gone);
    return gone.length;
  }

  stop() {
    this.stopped = true;
    this.timers.forEach((timer) => clearTimeout(timer));
    [...this.shown.keys()].forEach((key) => this.release(key));
  }
}
