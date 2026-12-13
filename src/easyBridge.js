/**
 * Easy Bridge: a desktop app that runs Homebridge and this plugin in one process. Before the plugin
 * loads it puts `globalThis.easyBridge` in place, with `register(pluginName, provider)`. Where it is
 * there, this plugin hands it a provider: every control and reading of every appliance and TV,
 * whether or not its tile is switched on in the settings. Plain Homebridge has no such object, and
 * then nothing here runs at all.
 *
 * The provider reads the state the plugin already holds (no new request to an appliance), and sets
 * through the same commands Apple Home uses, over the connection already open: the same batching,
 * the same "not sent twice", the same shields. It writes nothing to the log.
 *
 *   list()                -> [{ id, name, uuid, online, features: [{ key, label, type, value, … }] }]
 *   set(id, key, value)   -> the value after the command, or throws an Error with a clear message
 *   onChange(callback)    -> callback(id) when a device's state changes; returns a function that stops it
 */

/** Hand the provider to Easy Bridge where it is present; otherwise do nothing and return null. */
export function registerEasyBridge(platform, pluginName) {
  const host = globalThis.easyBridge;
  if (!host || typeof host.register !== 'function') {
    return null;
  }
  const provider = createProvider(platform);
  host.register(pluginName, provider.api);
  return provider;
}

export function createProvider(platform) {
  const listeners = new Set();
  const watched = new Map(); // id -> stop watching

  const devices = () => {
    const out = [];
    for (const [id, d] of platform.devices ?? []) {
      if (d.handler?.control) {
        out.push({ id, name: d.entry?.name ?? d.handler.displayName, uuid: d.accessory?.UUID ?? null, control: d.handler.control, link: d.link });
      }
    }
    for (const tv of platform.tvs ?? []) {
      const id = tv.entry?.id;
      if (id && tv.control) {
        out.push({ id, name: tv.displayName, uuid: (tv.accessory ?? tv.switchAccessory)?.UUID ?? null, control: tv.control, link: null });
      }
    }
    return out;
  };

  const tell = (id) => {
    for (const listener of listeners) {
      try {
        listener(id);
      } catch { /* the app's own error stays in the app */ }
    }
  };

  /** Follow one device's changes, once someone asked for them. Called again when a device is added or rebuilt. */
  const watch = (id) => {
    if (!listeners.size) {
      return;
    }
    watched.get(id)?.();
    watched.delete(id);
    const device = devices().find((d) => d.id === id);
    if (!device) {
      return;
    }
    if (device.link) {
      const changed = () => tell(id);
      device.link.on('update', changed);
      device.link.on('availability', changed);
      watched.set(id, () => {
        device.link.off('update', changed);
        device.link.off('availability', changed);
      });
    } else if (device.control.onChange) {
      watched.set(id, device.control.onChange(() => tell(id)));
    }
  };

  const api = {
    async list() {
      return devices().map((d) => {
        let features = [];
        let online = false;
        try {
          online = Boolean(d.control.online());
          features = d.control.features();
        } catch {
          // A device that cannot describe itself right now is listed without controls.
        }
        return { id: d.id, name: d.name, uuid: d.uuid, online, features };
      });
    },
    async set(id, key, value) {
      const device = devices().find((d) => d.id === id);
      if (!device) {
        throw new Error(`No device with id "${id}".`);
      }
      return device.control.set(key, value);
    },
    onChange(callback) {
      if (typeof callback !== 'function') {
        throw new Error('onChange takes a function.');
      }
      const first = listeners.size === 0;
      listeners.add(callback);
      if (first) {
        for (const d of devices()) {
          watch(d.id);
        }
      }
      return () => {
        listeners.delete(callback);
        if (!listeners.size) {
          for (const stop of watched.values()) {
            stop();
          }
          watched.clear();
        }
      };
    },
  };

  return {
    api,
    watch,
    stop() {
      for (const stop of watched.values()) {
        stop();
      }
      watched.clear();
      listeners.clear();
    },
  };
}
