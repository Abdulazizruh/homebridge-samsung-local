/**
 * Optional interface for desktop apps that run Homebridge with this plugin inside them. It does
 * something only where such an app has put `globalThis.easyBridge` in place before the plugin
 * loads; in Homebridge itself that object does not exist, and nothing here runs.
 *
 * It opens no connection of its own, to an appliance, a TV or the cloud, and writes no file. It
 * writes nothing to the log. Values are read from the state the plugin already holds; commands go
 * through the same paths as Apple Home's (the same batching, "not sent twice" and protections),
 * over the connection that is already open.
 *
 * The app is handed a provider:
 *   list()              -> [{ id, name, uuid, online, features: [{ key, label, type, value, … }] }]
 *                          type: 'bool' | 'enum' | 'number' | 'reading'; inHome: whether it shows
 *                          in Apple Home now; uuid: the device's main accessory in the bridge
 *   set(id, key, value) -> the value after the command, or throws an Error with a clear message
 *   onChange(callback)  -> callback(id) when a device's state changes; returns a function to stop
 */
import { courseName, WASHER_CONTROLS, washerControls } from './capabilities/washer.js';

const AC_LABELS = {
  windFree: 'WindFree', fast: 'Fast', quiet: 'Quiet', sleep: 'Sleep', smart: 'Eco', comfort: 'Comfort',
  twoStep: '2-Step', motionDirect: 'Wind Follows', motionIndirect: 'Wind Avoids',
  light: 'Light Display', beep: 'Beep', autoClean: 'Auto Clean', swingLR: 'Swing L-R', swingUD: 'Swing U-D',
  humidity: 'Humidity', filter: 'Filter', outdoor: 'Out Temp',
};
const PRESETS = ['windFree', 'fast', 'quiet', 'sleep', 'smart', 'comfort', 'twoStep', 'motionDirect', 'motionIndirect'];
const AC_MODES = [['cool', 'Cool'], ['heat', 'Heat'], ['auto', 'Auto'], ['dry', 'Dry'], ['fan', 'Purify']];
const AC_SPEEDS = [['auto', 'Auto'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['turbo', 'Turbo']];
const WASHER_LABELS = {
  finished: 'Finished', progress: 'Progress', kidsLock: 'Kids Lock',
  ctlPower: 'Power', ctlRun: 'Start Pause', ctlStop: 'Cancel Cycle', ctlBuzzer: 'Sound', ctlSpin: 'Spin', ctlRinse: 'Rinse',
  ctlWaterTemp: 'Water Temp', ctlWaterLevel: 'Water Level', ctlWashTime: 'Wash Time', ctlCourse: 'Course',
  ctlSuperSpeed: 'Super Speed', ctlBubbleSoak: 'Bubble Soak', ctlBubbleStorm: 'Eco Bubble', ctlKidsLock: 'Kids Lock',
};
const spaced = (value) => String(value).replace(/([a-z])([A-Z])/g, '$1 $2');

/**
 * The one call from the platform. In Homebridge itself it only finds no `globalThis.easyBridge` at
 * launch, and does nothing else.
 */
export function attachHostControl(platform, api, pluginName) {
  let provider = null;
  api.on('didFinishLaunching', () => {
    const host = globalThis.easyBridge;
    if (!host || typeof host.register !== 'function') {
      return;
    }
    try {
      provider = createProvider(platform);
      host.register(pluginName, provider.api);
    } catch {
      provider?.stop();
      provider = null; // the app's own failure stays in the app
    }
  });
  api.on('shutdown', () => provider?.stop());
}

/** An error the app can show: what a HomeKit status code meant, in words. */
function plain(err, name, label) {
  const status = err?.hapStatus ?? err?.status;
  if (status === -70402) {
    return new Error(`${name} did not answer. ${label} was not changed.`);
  }
  if (status === -70410) {
    return new Error(`${name} does not accept this ${label} value.`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

/** The checks every control shares; returns the feature, or throws. */
function checked(features, name, key, value, { exact = false, bounded = false } = {}) {
  const feature = features.find((f) => f.key === key);
  if (!feature) {
    throw new Error(`"${key}" is not a control of ${name}.`);
  }
  if (feature.type === 'reading') {
    throw new Error(`"${feature.label}" is a reading and cannot be set.`);
  }
  if (feature.type === 'bool' && typeof value !== 'boolean') {
    throw new Error(`"${feature.label}" takes true or false.`);
  }
  if (feature.type === 'enum' && !feature.options.some((o) => (exact ? o.value === value : String(o.value) === String(value)))) {
    throw new Error(`"${feature.label}" takes one of: ${feature.options.map((o) => o.value).join(', ')}.`);
  }
  if (feature.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value) || (bounded && (value < feature.min || value > feature.max)))) {
    throw new Error(`"${feature.label}" takes a number${bounded ? ` from ${feature.min} to ${feature.max}` : ''}.`);
  }
  return feature;
}

// ---- air conditioners ----

function acFeatures(h) {
  const ac = h.matter;
  const s = ac.supports();
  const st = ac.state();
  if (!s || !st) {
    return [];
  }
  const has = (key) => h.services.has(key);
  const hasChar = (service, name) => Boolean(h.services.get(service)?.testCharacteristic(h.hap.Characteristic[name]));
  const out = [];
  if (s.power) {
    out.push({ key: 'power', label: 'Power', type: 'bool', value: st.power === true, inHome: true, group: 'main' });
  }
  if (s.targetTemperature) {
    const range = s.temperatureRange ?? { min: 16, max: 30, step: 1 };
    out.push({ key: 'targetTemperature', label: 'Target Temperature', type: 'number', value: st.targetTemperature ?? null,
      min: range.min, max: range.max, step: range.step, unit: '°C', inHome: true, group: 'main' });
  }
  const modes = AC_MODES.filter(([mode]) => s.modes?.[mode]);
  if (modes.length) {
    out.push({ key: 'mode', label: 'Mode', type: 'enum', value: st.mode ?? null, options: modes.map(([value, label]) => ({ value, label })), inHome: true, group: 'mode' });
  }
  const speeds = AC_SPEEDS.filter(([speed]) => speed in (s.fan?.speeds ?? {}));
  if (s.fan && speeds.length) {
    out.push({ key: 'fan', label: 'Fan', type: 'enum', value: st.fan ?? null, options: speeds.map(([value, label]) => ({ value, label })),
      inHome: has('fan') || (has('heaterCooler') && ac.manualSpeeds().length > 0) || ['fanAuto', 'fanTurbo', 'fanLow', 'fanMedium', 'fanHigh'].some(has), group: 'fan' });
  }
  for (const name of PRESETS) {
    const viaPreset = Boolean(s.presets?.names.includes(name));
    const viaResource = name === 'windFree' && !viaPreset && Boolean(s.windFreeResource);
    if (viaPreset || viaResource) {
      out.push({ key: name, label: AC_LABELS[name], type: 'bool', value: viaResource ? st.windFreeResource === true : st.preset === name, inHome: has(name), group: 'feature' });
    }
  }
  if (s.light) {
    out.push({ key: 'light', label: AC_LABELS.light, type: 'bool', value: Boolean(st.power) && Boolean(st.light), inHome: has('light'), group: 'feature' });
  }
  for (const key of ['beep', 'autoClean']) {
    if (s[key]) {
      out.push({ key, label: AC_LABELS[key], type: 'bool', value: st[key] === true, inHome: has(key), group: 'feature' });
    }
  }
  if (ac.verticalSwing()) {
    out.push({ key: 'swingUD', label: AC_LABELS.swingUD, type: 'bool', value: st.power === true && (st.swing === 'vertical' || st.swing === 'both'),
      inHome: has('swingUD') || hasChar('fan', 'SwingMode'), group: 'swing' });
  }
  if (s.swing?.options.some((o) => o === 'horizontal' || o === 'both')) {
    out.push({ key: 'swingLR', label: AC_LABELS.swingLR, type: 'bool', value: st.power === true && (st.swing === 'horizontal' || st.swing === 'both'), inHome: has('swingLR'), group: 'swing' });
  }
  const reading = (key, label, value, unit, inHome) => out.push({ key, label, type: 'reading', value: value ?? null, unit, inHome, readOnly: true, group: 'reading' });
  if (typeof st.currentTemperature === 'number') {
    reading('currentTemperature', 'Current Temperature', st.currentTemperature, '°C', true);
  }
  if (s.humidity === true) {
    reading('humidity', AC_LABELS.humidity, st.humidity, '%', has('humidity') || hasChar('heaterCooler', 'CurrentRelativeHumidity'));
  }
  if (s.outdoorTemperature) {
    reading('outdoorTemperature', AC_LABELS.outdoor, st.outdoorTemperature, '°C', has('outdoor'));
  }
  if (s.filter) {
    reading('filterLife', AC_LABELS.filter, Math.min(100, Math.max(0, 100 - (st.filterUsagePercent ?? 0))), '%', has('filter') || hasChar('heaterCooler', 'FilterLifeLevel'));
  }
  if (s.powerWatts) {
    reading('powerWatts', 'Power Now', st.powerWatts, 'W', Boolean(h.features.energyEve));
  }
  if (s.energyKWh) {
    reading('energyKWh', 'Energy Total', st.energyKWh, 'kWh', Boolean(h.features.energyEve));
  }
  return out;
}

async function acSet(h, name, key, value) {
  const feature = checked(acFeatures(h), name, key, value, { exact: true });
  if (!h.online) {
    throw new Error(`${name} is not reachable right now.`);
  }
  const ac = h.matter;
  const s = ac.supports();
  try {
    if (key === 'power') {
      await ac.setPower(value);
    } else if (key === 'targetTemperature') {
      const step = feature.step > 0 ? feature.step : 1;
      await ac.setTarget(Math.round(Math.round(value / step) * step * 100) / 100);
    } else if (key === 'mode') {
      await ac.setMode(value);
    } else if (key === 'fan') {
      await ac.command('fan', value, `fan ${value}`);
    } else if (PRESETS.includes(key)) {
      if (key === 'windFree' && !s.presets?.names.includes(key) && s.windFreeResource) {
        await ac.command('windFreeResource', value, AC_LABELS[key]);
      } else {
        await ac.command('preset', { name: key, on: value }, `${AC_LABELS[key]} ${value ? 'on' : 'off'}`);
      }
    } else if (key === 'light') {
      await ac.command('light', value, 'display light');
    } else if (key === 'beep') {
      await ac.command('beep', value);
    } else if (key === 'autoClean') {
      await ac.command('autoClean', value, 'auto clean');
    } else if (key === 'swingUD' || key === 'swingLR') {
      await ac.setSwing(key === 'swingUD' ? 'vertical' : 'horizontal', value);
    }
  } catch (err) {
    throw plain(err, name, feature.label);
  }
  ac.show();
  return acFeatures(h).find((f) => f.key === key)?.value ?? null;
}

// ---- washers ----

function washerFeatures(h) {
  const res = h.link.resources ?? h.context.resources ?? null;
  if (!h.model || !res) {
    return [];
  }
  const s = h.model.supports;
  const st = h.model.state;
  const has = (key) => h.services.has(key);
  const out = [];
  const reading = (key, label, value, unit, inHome) => out.push({ key, label, type: 'reading', value: value ?? null, ...(unit ? { unit } : {}), inHome, readOnly: true, group: 'reading' });
  if (s.cycle) {
    reading('cycle', 'Cycle', st.running ? 'running' : st.paused ? 'paused' : st.finished ? 'finished' : 'idle', null, has('cycle'));
    reading('finished', WASHER_LABELS.finished, Boolean(h.finished), null, has('finished'));
  }
  if (s.remainingTime) {
    reading('remaining', 'Remaining', Math.round(st.remainingSeconds / 60), 'min', has('cycle') && h.cycleStyle !== 'sensor');
  }
  if (s.progress) {
    reading('progress', WASHER_LABELS.progress, st.percent, '%', has('progress'));
  }
  if (s.stages.length) {
    reading('stage', 'Stage', st.stage, null, s.stages.some((x) => has(x)));
  }
  const controls = washerControls(res);
  if (s.kidsLock && !controls.ctlKidsLock) {
    reading('kidsLock', WASHER_LABELS.kidsLock, st.kidsLock, null, has('kidsLock'));
  }
  if (s.powerWatts) {
    reading('powerWatts', 'Power Now', st.powerWatts, 'W', Boolean(h.features.energyEve));
  }
  if (s.energyKWh) {
    reading('energyKWh', 'Energy Total', st.energyKWh, 'kWh', Boolean(h.features.energyEve));
  }
  for (const id of WASHER_CONTROLS) {
    const control = controls[id];
    if (!control) {
      continue;
    }
    const group = ['ctlPower', 'ctlRun', 'ctlStop'].includes(id) ? 'main' : id === 'ctlCourse' ? 'mode' : 'feature';
    if (control.kind === 'choice') {
      const options = control.values.map((v) => ({ value: String(v), label: id === 'ctlCourse' ? (courseName(res, v) ?? String(v)) : spaced(v) }));
      out.push({ key: id, label: WASHER_LABELS[id], type: 'enum', value: h.host.chosen(id) || null, options,
        inHome: [...h.services.keys()].some((k) => String(k).startsWith(`${id}:`)), group });
    } else if (control.kind === 'press') {
      // A press springs back: it reads off, and setting it on presses it once.
      out.push({ key: id, label: WASHER_LABELS[id], type: 'bool', value: false, inHome: has(id), group });
    } else {
      const held = h.switchHold?.[id];
      const now = held && held.until > Date.now() ? held.value : Boolean(control.current?.());
      out.push({ key: id, label: WASHER_LABELS[id], type: 'bool', value: Boolean(now),
        inHome: id === 'ctlKidsLock' ? has('kidsLock') && Boolean(h.features.ctlKidsLock) : has(id), group });
    }
  }
  return out;
}

async function washerSet(h, name, key, value) {
  checked(washerFeatures(h), name, key, value);
  if (!h.online) {
    throw new Error(`${name} is not reachable right now.`);
  }
  const kind = washerControls(h.link.resources ?? {})[key]?.kind;
  if (kind === 'choice') {
    h.host.choose(key, String(value));
  } else {
    h.host.tap(key, value, kind === 'press' ? 'press' : 'switch');
  }
  return washerFeatures(h).find((f) => f.key === key)?.value ?? null;
}

// ---- TVs ----

function tvFeatures(h) {
  const has = (key) => h.services.has(key);
  const tile = h.services.get('tv');
  const out = [
    { key: 'power', label: 'Power', type: 'bool', value: h.on, inHome: Boolean(tile) || has('power'), group: 'main' },
    { key: 'mute', label: 'Mute', type: 'bool', value: h.muted, inHome: has('speaker') || has('mute') || has('volumeLevel'), group: 'main' },
  ];
  if (h.volumeSlider) {
    out.push({ key: 'volume', label: 'Volume', type: 'number', value: h.volume, min: 0, max: 100, step: 1, unit: '%', inHome: has('volumeLevel'), group: 'main' });
  }
  out.push({ key: 'volumeStep', label: 'Volume', type: 'enum', value: null, options: [{ value: 'up', label: 'Volume Up' }, { value: 'down', label: 'Volume Down' }],
    inHome: has('speaker') || has('volumeUp') || has('volumeDown'), group: 'main' });
  out.push({ key: 'channel', label: 'Channel', type: 'enum', value: null, options: [{ value: 'up', label: 'Channel Up' }, { value: 'down', label: 'Channel Down' }],
    inHome: Boolean(tile) || has('channelUp') || has('channelDown'), group: 'main' });
  if (h.inputs.length) {
    const shown = tile?.getCharacteristic(h.hap.Characteristic.ActiveIdentifier).value;
    out.push({ key: 'input', label: 'Input', type: 'enum', value: h.inputNow ?? (tile ? shown : null) ?? null,
      options: h.inputs.map((i) => ({ value: i.id, label: i.name })), inHome: Boolean(tile), group: 'mode' });
  }
  return out;
}

async function tvSet(h, name, key, value) {
  const feature = checked(tvFeatures(h), name, key, value, { bounded: true });
  const option = feature.type === 'enum' ? feature.options.find((o) => String(o.value) === String(value)) : null;
  const tv = h.matter;
  const off = () => new Error(`${name} is off. ${feature.label} was not changed.`);
  const press = async (code, label) => {
    if (await tv.press(code, label) === 'off') {
      throw off();
    }
  };
  try {
    if (key === 'power') {
      await tv.power(value);
    } else if (!h.on && ['mute', 'volume', 'input'].includes(key)) {
      throw off();
    } else if (key === 'mute') {
      await tv.mute(value);
    } else if (key === 'volume') {
      await tv.setVolume(value);
    } else if (key === 'volumeStep') {
      await press(option.value === 'up' ? 'KEY_VOLUP' : 'KEY_VOLDOWN', 'volume');
    } else if (key === 'channel') {
      await press(option.value === 'up' ? 'KEY_CHUP' : 'KEY_CHDOWN', 'channel');
    } else if (key === 'input') {
      await tv.input(option.value);
      h.services.get('tv')?.updateCharacteristic(h.hap.Characteristic.ActiveIdentifier, option.value);
    }
  } catch (err) {
    throw plain(err, name, feature.label);
  }
  tv.show();
  return tvFeatures(h).find((f) => f.key === key)?.value ?? null;
}

// ---- the provider ----

export function createProvider(platform) {
  const listeners = new Set();
  const watched = new Map(); // id -> { source followed, stop }
  let sweep = null;

  const devices = () => {
    const out = [];
    for (const [id, d] of platform.devices ?? []) {
      const h = d.handler;
      const kind = h?.matter?.supports && typeof h.matter.command === 'function' ? 'ac' : h?.host?.tap ? 'washer' : null;
      if (kind) {
        out.push({ id, kind, h, name: d.entry?.name ?? h.displayName, uuid: d.accessory?.UUID ?? null, link: d.link });
      }
    }
    for (const h of platform.tvs ?? []) {
      if (h.entry?.id && h.matter?.input) {
        out.push({ id: h.entry.id, kind: 'tv', h, name: h.displayName, uuid: (h.accessory ?? h.switchAccessory)?.UUID ?? null, link: null });
      }
    }
    return out;
  };
  const featuresOf = (d) => (d.kind === 'ac' ? acFeatures(d.h) : d.kind === 'washer' ? washerFeatures(d.h) : tvFeatures(d.h));
  const onlineOf = (d) => (d.kind === 'tv' ? d.h.reachable !== false : Boolean(d.h.online));

  const tell = (id) => {
    for (const listener of listeners) {
      try {
        listener(id);
      } catch { /* the app's own error stays in the app */ }
    }
  };
  /** Follow every device not followed yet: those added since are found at the next look. */
  const follow = () => {
    if (!listeners.size) {
      return;
    }
    for (const d of devices()) {
      const source = d.link ?? d.h;
      const known = watched.get(d.id);
      if (known?.source === source) {
        continue;
      }
      known?.stop(); // rebuilt since: follow the new one
      if (d.link) {
        const changed = () => tell(d.id);
        d.link.on('update', changed);
        d.link.on('availability', changed);
        watched.set(d.id, { source, stop: () => { d.link.off('update', changed); d.link.off('availability', changed); } });
      } else {
        watched.set(d.id, { source, stop: d.h.matter.onChange(() => tell(d.id)) });
      }
    }
  };
  const unfollow = () => {
    clearInterval(sweep);
    sweep = null;
    for (const { stop } of watched.values()) {
      stop();
    }
    watched.clear();
  };

  const api = {
    async list() {
      follow();
      return devices().map((d) => {
        let features = [];
        let online = false;
        try {
          online = onlineOf(d);
          features = featuresOf(d);
        } catch {
          // a device that cannot describe itself right now is listed without controls
        }
        return { id: d.id, name: d.name, uuid: d.uuid, online, features };
      });
    },
    async set(id, key, value) {
      const d = devices().find((x) => x.id === id);
      if (!d) {
        throw new Error(`No device with id "${id}".`);
      }
      if (d.kind === 'ac') {
        return acSet(d.h, d.name, key, value);
      }
      return d.kind === 'washer' ? washerSet(d.h, d.name, key, value) : tvSet(d.h, d.name, key, value);
    },
    onChange(callback) {
      if (typeof callback !== 'function') {
        throw new Error('onChange takes a function.');
      }
      listeners.add(callback);
      follow();
      if (!sweep) {
        // A device added while the app listens is followed within a few seconds; nothing is asked of any device.
        sweep = setInterval(follow, 5000);
        sweep.unref?.();
      }
      return () => {
        listeners.delete(callback);
        if (!listeners.size) {
          unfollow();
        }
      };
    },
  };

  return { api, stop: () => { listeners.clear(); unfollow(); } };
}
