import { pruneSetup, trackSetup } from './homekit/tvSetup.js';
import { DropLog } from './dropLog.js';
import { AcAccessory, accessoryName } from './homekit/acAccessory.js';
import { WasherAccessory, partFeatures } from './homekit/washerAccessory.js';
import { ApplianceAccessory } from './homekit/applianceAccessory.js';
import { TvAccessory, sequencesOf, switchesOf } from './homekit/tvAccessory.js';
import { SoundbarAccessory } from './homekit/soundbarAccessory.js';
import { SoundbarClient } from './soundbar/client.js';
import { pruneAppleRemote } from './appleRemote/bridge.js';
import { keepPort } from './homekit/tvPort.js';
import { describeDevice, familyOf, stableDeviceId } from './capabilities/index.js';
import { topResources } from './capabilities/washer.js';
import { DeviceLink, PartLink } from './deviceLink.js';
import { PROTOCOL as RAC, RacHelper } from './legacy/rac.js';
import { rememberNames } from './names.js';
import { shortId } from './redact.js';
import { HelperClient } from './runtime/helperClient.js';
import { helperSpawn } from './runtime/engine.js';
import { PLATFORM_NAME, PLUGIN_NAME, UUID_NAMESPACE } from './settings.js';
import { MatterSide, acParts, tvParts } from './matter/side.js';
import { attachHostControl } from './hostControl.js';
import fs from 'node:fs';
import { HEARTBEAT_MS, diskWrites, ensureDir, pluginPaths, readJson, snapshotFile, writeJson } from './storage.js';

const RETRY_STEPS_MS = [15_000, 30_000, 60_000, 120_000, 300_000];
const START_GAP_MS = 1000;
const START_SETTLE_MS = 5000;
const HELPER_RETRY_MS = [30_000, 60_000, 120_000, 300_000, 600_000];
// Measured in 1.12.0: nearly every reading differs from the one before (room temperature, power use,
// counters), which wrote about 3,000 files an hour, 54.6 MB in 2.7 h, on what is often a memory card.
// What the settings page shows (on or off, mode, set temperature, a cycle) reaches the disk at once;
// the rest of a reading at most every five minutes; an unchanged one every ten.
const SNAPSHOT_CHANGED_MS = 3_000; // a change the settings page shows reaches the disk this soon
const SNAPSHOT_CHANGED_GAP_MS = 60_000; // and once written, the next such change waits this long (a washer's time left ticks every minute)
const SNAPSHOT_DETAIL_MS = 300_000; // other changes (temperatures, energy, counters) at most this often
const SNAPSHOT_SAME_MS = 600_000; // unchanged readings only refresh the file's time
/** Parts of a reading that move on their own all the time and are not what the page shows first. */
const DRIFTING = /^\/(energy|humidity|sensors|diagnosis|realtimenotiforclient|timezone|alarms|file|information|configuration|wirelessinfo|otninformation|rm|water\/consumption|filter)\/|^\/temperature\/current\//;
/**
 * Words inside an air conditioner's mode that move on their own: the outdoor temperature, and a time
 * counter while the unit is on. Counted as shown, they could write a running unit's file every minute.
 */
const DRIFTING_WORDS = /^(OutdoorTemp|DurationOn)_/;
const V = 'x.com.samsung.da.';

/** One part of a reading without what drifts inside it: those words, and the room's temperature in a list of temperatures. */
function steady(rep) {
  if (!rep || typeof rep !== 'object' || Array.isArray(rep)) {
    return rep;
  }
  const out = { ...rep };
  if (Array.isArray(out[`${V}options`])) {
    out[`${V}options`] = out[`${V}options`].filter((word) => typeof word !== 'string' || !DRIFTING_WORDS.test(word));
  }
  if (Array.isArray(out[`${V}items`])) {
    out[`${V}items`] = out[`${V}items`].map((item) => {
      if (!item || typeof item !== 'object') {
        return item;
      }
      const { [`${V}current`]: _room, ...rest } = item;
      return rest;
    });
  }
  return out;
}

/** A reading without its drifting parts: when this changes, the snapshot is written at once. */
export function headline(resources) {
  return JSON.stringify(Object.fromEntries(Object.entries(resources ?? {})
    .filter(([path]) => !DRIFTING.test(path)).map(([path, rep]) => [path, steady(rep)])));
}

/**
 * Homebridge dynamic platform. Glue only: it reads the config, keeps the
 * helper running, and pairs each configured appliance with an accessory.
 */
export class SamsungLocalPlatform {
  /** How often the saved settings are looked at for changes (see #watchConfig). */
  static configWatchMs = 2000;
  /** How long the extra characteristic stays before it is taken away again (see refreshHome). */
  static refreshHoldMs = 5000;
  /** After parts were removed, how long to wait before asking the Home app to read again. */
  static refreshAfterMs = 15_000;
  /** A new request this soon after the last one is ignored. */
  static refreshQuietMs = 30_000;
  /** The stability figures reach the disk at most this often. */
  static stabilityGapMs = 60_000;

  /**
   * @param {import('homebridge').Logging} log
   * @param {import('homebridge').PlatformConfig} config
   * @param {import('homebridge').API} api
   * @param {{createHelper?: Function}} [overrides] test seam
   */
  constructor(log, config, api, overrides = {}) {
    this.log = log;
    this.config = config ?? {};
    this.api = api;
    this.overrides = overrides;
    this.cached = new Map(); // uuid -> PlatformAccessory restored by Homebridge
    this.devices = new Map(); // deviceId -> {link, handler, accessory, entry}
    this.retryTimers = new Set();
    this.paths = pluginPaths(api.user.storagePath());
    this.drops = new DropLog({
      load: () => readJson(this.paths.stability),
      // Each short pause, command and key press changes the figures: written at most once a minute.
      save: (state) => this.#saveStability(state),
    });
    this.stabilityNames = new Set();
    const stability = setInterval(() => {
      if (this.drops.due()) {
        this.drops.keepOnly([...this.stabilityNames]);
        for (const line of this.drops.report()) {
          this.log.info(line);
        }
        this.log.info(diskLine());
      }
    }, 10 * 60 * 1000);
    stability.unref?.();
    this.retryTimers.add(stability);
    this.helper = null;
    this.stopping = false;
    // What HomeKit holds of this bridge now: kept by Homebridge from the last run, or added in this one.
    this.registered = new Set();
    // The Matter side exists only where Matter is switched on for this bridge in Homebridge.
    this.matterSide = null;
    try {
      if (api.matter && (typeof api.isMatterEnabled !== 'function' || api.isMatterEnabled())) {
        this.matterSide = new MatterSide({ api, log, plugin: PLUGIN_NAME, platform: PLATFORM_NAME, retryMs: overrides.matterRetryMs });
      }
    } catch (err) {
      this.log.warn(`Matter could not be prepared: ${err.message} HomeKit is not affected.`);
    }

    attachHostControl(this, api, PLUGIN_NAME); // optional, for desktop apps only: see src/hostControl.js
    api.on('didFinishLaunching', () => {
      this.start().catch((err) => this.log.error(`Startup failed: ${err.message}`));
    });
    api.on('shutdown', () => {
      this.stop();
    });
  }

  /**
   * The settings saved while the bridge runs. Homebridge reads them only at start; the options of
   * an air conditioner or a washer (which tiles it has, the cycle tile's look) are applied at once
   * instead, so ticking a switch on or off needs no restart. The rest (appliances added or removed,
   * names, engine, the air conditioner look, a group's switch shape, TV options) still waits for
   * the next start, and the log says so.
   */
  #watchConfig() {
    const file = this.overrides.configPath ?? this.api.user?.configPath?.();
    if (!file) {
      return;
    }
    let timer = null;
    const onChange = (now, before) => {
      if (now.mtimeMs === before.mtimeMs) {
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => this.#configChanged(file), 300);
      timer.unref?.();
    };
    fs.watchFile(file, { interval: SamsungLocalPlatform.configWatchMs, persistent: false }, onChange);
    this.unwatchConfig = () => { clearTimeout(timer); fs.unwatchFile(file, onChange); };
  }

  #configChanged(file) {
    if (this.stopping) {
      return;
    }
    let block;
    try {
      const all = JSON.parse(fs.readFileSync(file, 'utf8'));
      const mine = (all.platforms ?? []).filter((p) => p?.platform === PLATFORM_NAME);
      block = mine.find((p) => p.name === this.config.name) ?? mine[0];
    } catch {
      return; // half written or not JSON yet: the next save is read
    }
    if (!block) {
      return;
    }
    const saved = Array.isArray(block.devices) ? block.devices : [];
    let later = false;
    const done = {};
    // How each appliance is shown (HomeKit, Matter or both), before the saved settings are taken.
    const viaBefore = new Map([...this.devices].map(([id, d]) => [id, `${this.#via(d.entry)}/${d.entry.matterGroup !== false}`]));
    const tvVia = (list, all) => JSON.stringify(list.filter((d) => d?.type === 'tv' || d?.type === 'soundbar').map((d) => [d.id, d.via ?? null, d.matterGroup ?? null, all ?? null]));
    if (this.matterSide && tvVia(saved, block.via) !== tvVia(this.config.devices ?? [], this.config.via)) {
      later = true; // a TV's choice: at the next start, as its other options
    }
    this.config.via = block.via;
    for (const [deviceId, device] of this.devices) {
      const next = saved.find((d) => d && d.id === deviceId);
      if (!next) {
        later = true; // removed: at the next start
        continue;
      }
      device.entry.via = next.via;
      device.entry.matterGroup = next.matterGroup;
      const keptEntry = (this.config.devices ?? []).find((d) => d && d.id === deviceId);
      if (keptEntry) {
        keptEntry.via = next.via;
        keptEntry.matterGroup = next.matterGroup;
      }
      const washer = device.handler instanceof WasherAccessory;
      const look = (e) => JSON.stringify({ features: e.features ?? {}, ...(washer ? { cycleStyle: e.cycleStyle ?? 'valve' } : { tempStep: e.tempStep === 0.5 ? 0.5 : null }) });
      if ((next.name ?? null) !== (device.entry.name ?? null) || next.enabled === false
        || (washer && (next.switchShape ?? 'rect') !== (device.entry.switchShape ?? 'rect'))) {
        later = true;
      }
      if (look(device.entry) === look(next)) {
        continue;
      }
      if (!(device.handler instanceof AcAccessory) && !washer) {
        later = true;
        continue;
      }
      const { added, removed } = washer
        ? device.handler.applyOptions({ features: next.features ?? {}, cycleStyle: next.cycleStyle })
        : device.handler.applyFeatures(next.features ?? {}, { tempStep: next.tempStep });
      if (device.top) {
        // The second compartment follows the appliance's tiles and sensors.
        device.top.handler.applyOptions({ features: partFeatures(next.features ?? {}), cycleStyle: next.cycleStyle });
        this.#homeKit([device.top.accessory], this.#via(device.entry) !== 'matter');
      }
      const stepChanged = !washer && (next.tempStep === 0.5) !== (device.entry.tempStep === 0.5);
      device.entry.features = next.features;
      if (washer) {
        device.entry.cycleStyle = next.cycleStyle;
      } else {
        device.entry.tempStep = next.tempStep;
      }
      const kept = (this.config.devices ?? []).find((d) => d && d.id === deviceId);
      if (kept) {
        kept.features = next.features;
        if (washer) {
          kept.cycleStyle = next.cycleStyle;
        } else {
          kept.tempStep = next.tempStep;
        }
      }
      this.#homeKit([device.accessory], this.#via(device.entry) !== 'matter');
      this.#showMatter(deviceId); // the same parts over Matter
      done[deviceId] = { added, removed };
      const said = [added.length ? `added ${added.join(', ')}` : '', removed.length ? `removed ${removed.join(', ')}` : '',
        stepChanged ? `temperature step in Apple Home ${device.handler.homeStep}°` : ''].filter(Boolean).join('; ');
      this.log.info(`[${device.entry.name ?? deviceId}] options applied without a restart${said ? `: ${said}` : ''}.`);
    }
    for (const [deviceId, device] of this.devices) {
      const now = `${this.#via(device.entry)}/${device.entry.matterGroup !== false}`;
      if (viaBefore.has(deviceId) && viaBefore.get(deviceId) !== now) {
        this.#applyVia(deviceId, viaBefore.get(deviceId).split('/')[0]);
        done[deviceId] ??= { added: [], removed: [] };
      }
    }
    if (Object.values(done).some((d) => d.removed.length)) {
      this.#refreshSoon('parts were removed');
    }
    // A soundbar is new when none of that id runs yet; a TV's options apply at the next start anyway.
    const soundbarRuns = (id) => (this.soundbars ?? []).some((h) => h.entry.id === id);
    if (saved.some((d) => d?.id && d.enabled !== false && d.type !== 'tv' && (d.type === 'soundbar' ? !soundbarRuns(d.id) : !this.devices.has(d.id)))) {
      later = true; // a new appliance: at the next start
    }
    try {
      // The settings page waits for this before it says the change is in Apple Home.
      writeJson(this.paths.applied, { at: Date.now(), devices: done, later });
    } catch { /* the page then says it could not confirm */ }
    if (later && !this.saidLater) {
      this.saidLater = true;
      this.log.info('Some of the saved changes (appliances added or removed, names, a switch shape, TV options) apply at the next restart of this bridge.');
    }
  }

  /** The accessories inside this bridge. A TV tile is published on its own and is not one of them. */
  #bridged() {
    const list = new Set([...this.devices.values()].map((d) => d.accessory));
    for (const accessory of this.cached.values()) {
      list.add(accessory);
    }
    for (const tv of this.tvs ?? []) {
      if (tv.switchAccessory) {
        list.add(tv.switchAccessory);
      }
    }
    return [...list].filter((a) => a && this.registered.has(a.UUID));
  }

  /**
   * Has the Home app read every accessory of the bridge again. A part turned off in the settings is
   * already gone from the bridge, but the Home app can keep showing its own saved copy as "No
   * Response". One characteristic (Hardware Revision) is added to each accessory's information and
   * taken away 5 s later: two real changes, so the bridge's configuration number goes up twice and
   * the Home app fetches the list twice, ending on the right one. Nothing shows in the Home app and
   * nothing restarts. Returns how many accessories were asked.
   */
  refreshHome(reason) {
    // One at a time, and none within 30 s of the last: the changes do not pile up.
    if (this.stopping || Date.now() - (this.refreshedAt ?? -Infinity) < SamsungLocalPlatform.refreshQuietMs) {
      return 0;
    }
    const { Service, Characteristic } = this.api.hap;
    const infos = this.#bridged().map((a) => a.getService(Service.AccessoryInformation)).filter(Boolean);
    // An accessory that already has a hardware revision is left exactly as it is.
    const added = infos.filter((info) => !info.testCharacteristic(Characteristic.HardwareRevision));
    if (!added.length) {
      return 0;
    }
    this.refreshedAt = Date.now();
    this.log.info(`Asking the Home app to read every accessory again (${reason}).`);
    for (const info of added) {
      info.addCharacteristic(Characteristic.HardwareRevision).updateValue('1.0');
    }
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      for (const info of added) {
        if (info.testCharacteristic(Characteristic.HardwareRevision)) {
          info.removeCharacteristic(info.getCharacteristic(Characteristic.HardwareRevision));
        }
      }
    }, SamsungLocalPlatform.refreshHoldMs);
    timer.unref?.();
    this.retryTimers.add(timer);
    return added.length;
  }

  /** The same over Matter, for the accessories shown there; none within 30 s of the last. */
  #refreshMatter() {
    const side = this.matterSide;
    if (!side || this.stopping || !side.live?.size || Date.now() - (this.matterRefreshedAt ?? -Infinity) < SamsungLocalPlatform.refreshQuietMs) {
      return;
    }
    this.matterRefreshedAt = Date.now();
    side.refresh()
      .then((n) => { if (n) { this.log.info(`Asking the Home app to read every Matter accessory again (${n}).`); } })
      .catch((err) => this.log.debug(`Matter refresh: ${err.message}`));
  }

  /** refreshHome a little later, once: after parts were removed while the bridge runs, or at start. */
  #refreshSoon(reason) {
    clearTimeout(this.refreshTimer);
    this.retryTimers.delete(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.retryTimers.delete(this.refreshTimer);
      this.refreshHome(reason);
    }, SamsungLocalPlatform.refreshAfterMs);
    this.refreshTimer.unref?.();
    this.retryTimers.add(this.refreshTimer);
  }

  /** The settings page's "Refresh the Home app" button writes a small file; this answers it. */
  #watchHomeRefresh() {
    const file = this.paths.homeRefresh;
    const onChange = (now, before) => {
      if (now.mtimeMs && now.mtimeMs !== before.mtimeMs) {
        this.refreshHome('asked from the settings page');
        this.#refreshMatter();
      }
    };
    fs.watchFile(file, { interval: SamsungLocalPlatform.configWatchMs, persistent: false }, onChange); // every 2 s
    this.unwatchHomeRefresh = () => fs.unwatchFile(file, onChange);
  }

  /** The air conditioners the Home app draws by another part than their climate part, by name. */
  #drawnWrong() {
    return [...this.devices].filter(([, d]) => d.handler instanceof AcAccessory && this.registered.has(d.accessory.UUID) && d.handler.drawnByAnotherPart);
  }

  /** "Refresh the Home app" on the settings page also writes this file when such air conditioners are listed. */
  #watchClimateFirst() {
    const file = this.paths.climateFirst;
    const onChange = (now, before) => {
      if (now.mtimeMs && now.mtimeMs !== before.mtimeMs) {
        this.climateFirst().catch((err) => this.log.warn(`Putting the climate part first failed: ${err.message}`));
      }
    };
    fs.watchFile(file, { interval: SamsungLocalPlatform.configWatchMs, persistent: false }, onChange);
    this.unwatchClimateFirst = () => fs.unwatchFile(file, onChange);
  }

  /**
   * For every air conditioner the Home app draws as a fan or a switch: its other parts are made
   * anew, so the climate part is the lowest-numbered one. Asked for by the owner, never by itself:
   * what the Home app holds about those other parts (a typed name, an automation) goes with it.
   */
  async climateFirst() {
    const wrong = this.#drawnWrong();
    if (!wrong.length || this.stopping) {
      return 0;
    }
    await Promise.all(wrong.map(async ([deviceId, device]) => {
      const parts = await device.handler.climateFirst(this.overrides.climateFirstMs);
      if (this.stopping) {
        return;
      }
      this.#homeKit([device.accessory], this.#via(device.entry) !== 'matter');
      this.#showMatter(deviceId); // the same parts over Matter
      this.log.info(`[${device.entry.name ?? deviceId}] its ${parts.length} other parts were made anew, so the Home app draws it as an air conditioner. Close the Home app and open it again if the tile still shows the old picture.`);
    }));
    setTimeout(() => this.beatNow?.(), 1500).unref?.(); // the page stops listing them once the bridge has numbered the new parts
    return wrong.length;
  }

  /**
   * Gives a kept accessory the appliance's present name, also in its information, which is what
   * the Home app lists when the bridge is added. Homebridge's own rename leaves that as it was
   * when the accessory was made: an appliance named later kept its model as its name there. The
   * names of the tiles, and any name typed in the Home app, are not touched.
   */
  #rename(accessory, name) {
    if (!accessory || !name) {
      return;
    }
    if (accessory.displayName !== name) {
      accessory.updateDisplayName?.(name);
      accessory.displayName = name;
    }
    const { Service, Characteristic } = this.api.hap;
    const info = accessory.getService(Service.AccessoryInformation);
    if (info && info.getCharacteristic(Characteristic.Name).value !== name) {
      info.setCharacteristic(Characteristic.Name, name);
    }
  }

  /** Homebridge hands back accessories from its cache before launch. */
  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
    this.registered.add(accessory.UUID);
  }

  /** Called by Homebridge for every Matter accessory it kept from the last run. */
  configureMatterAccessory(accessory) {
    this.matterSide?.configure(accessory);
  }

  /**
   * How an appliance is shown: 'homekit' (as always), 'both', or 'matter' alone. Its own choice
   * comes first, then the one for all appliances. Without Matter on this bridge it is HomeKit.
   */
  #via(entry) {
    if (!this.matterSide) {
      return 'homekit';
    }
    const pick = (v) => (v === 'both' || v === 'matter' || v === 'homekit' ? v : null);
    return pick(entry?.via) ?? pick(this.config.via) ?? 'homekit';
  }

  /**
   * Every accessory enters HomeKit, is updated there or leaves it through here. The accessories of
   * an appliance shown over Matter alone are kept out of all three: telling Homebridge about one in
   * any way would save it again, and it would be back in HomeKit at the next start.
   * @returns {{ added: number, removed: number }}
   */
  #homeKit(accessories, wanted = true) {
    const add = [];
    const update = [];
    const remove = [];
    for (const accessory of accessories.filter(Boolean)) {
      const inside = this.registered.has(accessory.UUID);
      if (wanted) {
        (inside ? update : add).push(accessory);
      } else if (inside) {
        remove.push(accessory);
      }
    }
    if (add.length) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, add);
      add.forEach((a) => this.registered.add(a.UUID));
    }
    if (update.length) {
      this.api.updatePlatformAccessories(update);
    }
    if (remove.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, remove);
      remove.forEach((a) => this.registered.delete(a.UUID));
    }
    return { added: add.length, removed: remove.length };
  }

  /** The accessories of one appliance in this bridge: its own, and one for each group of switches. */
  #accessoriesOf(deviceId) {
    const main = this.devices.get(deviceId)?.accessory;
    return [main, ...[...this.cached.values()].filter((a) => a.context?.groupOf === deviceId)].filter(Boolean);
  }

  /**
   * Shows one appliance over Matter as its choice says, or takes it off. Its own accessory with the
   * parts HomeKit has (an air conditioner's climate, fan and swing come from its handler), and each
   * group of switches as an accessory of its own, as in HomeKit.
   */
  #showMatter(deviceId) {
    const device = this.devices.get(deviceId);
    if (!this.matterSide || !device) {
      return;
    }
    const { entry, handler, link, accessory } = device;
    const on = this.#via(entry) !== 'homekit';
    const name = accessory.displayName;
    const online = () => Boolean(link.online);
    const keys = new Set();
    const show = (key, what) => {
      keys.add(key);
      this.matterSide.show(key, what)
        .then(() => this.matterSide.reachable(key, online()))
        .catch((err) => this.log.warn(`[${name}] Matter: ${err.message} HomeKit is not affected.`));
    };
    if (on) {
      const ac = handler instanceof AcAccessory ? handler.matter : null;
      const parts = ac ? acParts(this.api.matter, ac, name) : [];
      // An air conditioner not heard from yet has no climate to show: shown at its first reading.
      device.matterWaits = Boolean(ac) && (parts.length === 0 || !ac.state());
      if (!device.matterWaits) {
        const { Service } = this.api.hap;
        // The thermostat, the fan tile and the up-and-down swing switch are the climate, fan and swing parts already.
        const covered = ac ? (s) => s.UUID === Service.Fanv2.UUID || s.UUID === Service.Thermostat.UUID || (s.UUID === Service.Switch.UUID && s.subtype === 'sl-swingUD') : undefined;
        show(deviceId, { name, accessory, online, group: entry.matterGroup !== false, parts, skip: covered });
      }
      for (const group of this.#accessoriesOf(deviceId).filter((a) => a !== accessory)) {
        show(`${deviceId}:${group.UUID}`, { name: group.displayName, accessory: group, online, group: true });
      }
    }
    for (const key of device.matterKeys ?? []) {
      if (!keys.has(key)) {
        this.matterSide.show(key, null).catch(() => {});
      }
    }
    device.matterKeys = keys;
    this.#sweepMatter();
  }

  /** Matter accessories of what is no longer shown there are removed, once the opens have settled. */
  #sweepMatter() {
    if (!this.matterSide) {
      return;
    }
    clearTimeout(this.matterSweep);
    this.retryTimers.delete(this.matterSweep);
    this.matterSweep = setTimeout(() => {
      this.retryTimers.delete(this.matterSweep);
      // An appliance in the settings that is not built yet, or has nothing to show yet, keeps what it had.
      const entries = this.entries().filter((e) => e.id);
      const expected = (key) => {
        const entry = entries.find((e) => key === e.id || key.startsWith(`${e.id}:`));
        if (!entry || entry.type === 'tv' || entry.type === 'soundbar' || this.#via(entry) === 'homekit') {
          return false;
        }
        const device = this.devices.get(entry.id);
        return !device || Boolean(device.matterWaits);
      };
      this.matterSide.sweep(expected).catch(() => {});
    }, this.overrides.matterSweepMs ?? 5000);
    this.matterSweep.unref?.();
    this.retryTimers.add(this.matterSweep);
  }

  /**
   * The choice of an appliance changed while the bridge runs: its accessories enter or leave
   * HomeKit, and it is shown over Matter or taken off, without a restart.
   */
  /** How many configured appliances are shown through Matter now, by their present choice. */
  #matterShown() {
    return this.matterSide ? this.entries().filter((e) => this.#via(this.devices.get(e.id)?.entry ?? e) !== 'homekit').length : 0;
  }

  #applyVia(deviceId, before) {
    const device = this.devices.get(deviceId);
    const now = this.#via(device.entry);
    const moved = this.#homeKit(this.#accessoriesOf(deviceId), now !== 'matter');
    this.#showMatter(deviceId);
    this.drops.shown(this.#matterShown()); // the day's figures follow a choice made while the bridge runs
    const text = { homekit: 'HomeKit', both: 'HomeKit and Matter', matter: 'Matter alone' };
    this.log.info(`[${device.accessory.displayName}] now shown through ${text[now]}${before && before !== now ? ` (was ${text[before]})` : ''}.`);
    if (moved.removed) {
      this.#refreshSoon('an appliance was moved to Matter alone');
    }
  }

  /**
   * Configured appliances, each with the address it was last found at.
   * The settings hold the address the user typed; if the appliance has moved
   * since (same device id), the remembered address is used instead. Typing a
   * new address in the settings always wins over a remembered one.
   */
  entries() {
    const list = Array.isArray(this.config.devices) ? this.config.devices : [];
    this.addresses ??= readJson(this.paths.addresses, {}) ?? {};
    return list.filter((d) => d && typeof d.host === 'string' && d.host.trim() && d.enabled !== false)
      .map((d) => {
        const configHost = d.host.trim();
        const known = d.id ? this.addresses[d.id] : null;
        const follow = known && known.configHost === configHost;
        const host = follow && known.host ? known.host : configHost;
        return {
          ...d, host, configHost, mac: d.mac ?? known?.mac ?? null,
          port: d.port ?? (known && known.host === host ? known.port ?? null : null),
        };
      });
  }

  #rememberAddress(deviceId, entry, { host, mac, port = null }) {
    this.addresses ??= {};
    const previous = this.addresses[deviceId];
    const next = {
      configHost: entry.configHost ?? entry.host, host: host ?? entry.host, mac: mac ?? previous?.mac ?? null,
      // Remembered so the next start goes straight to it instead of searching.
      port: port ?? (previous && previous.host === (host ?? entry.host) ? previous.port ?? null : null),
    };
    if (previous && previous.configHost === next.configHost && previous.host === next.host && previous.mac === next.mac
      && (previous.port ?? null) === next.port) {
      return;
    }
    this.addresses[deviceId] = next;
    try {
      writeJson(this.paths.addresses, this.addresses);
    } catch (err) {
      this.log.debug(`could not save addresses: ${err.message}`);
    }
  }

  /** Said once at start: a polling interval saved below the minimum is raised, not refused. */
  #notePollFloor() {
    const asked = Number(this.config.pollInterval);
    if (Number.isFinite(asked) && asked > 0 && asked < MIN_POLL_S) {
      this.log.info(`Polling interval ${asked}s is below the minimum; ${MIN_POLL_S}s is used. It is stored as ${MIN_POLL_S} the next time the plugin settings are saved.`);
    }
  }

  async start() {
    this.#notePollFloor();
    ensureDir(this.paths.root);
    // A heartbeat, so the settings page can tell this bridge is running before it deletes the plugin's data.
    // liveOptions: this bridge applies air conditioner options saved in the settings without a restart.
    // Matter switched on for the bridge with nothing shown through it only costs: Homebridge runs
    // the bridge's Matter side all the same. Said once at each start, and counted for the day.
    const shownNow = () => this.#matterShown();
    this.matterShown = shownNow();
    this.drops.started({ matter: Boolean(this.matterSide), shown: this.matterShown });
    if (this.matterSide && this.matterShown === 0) {
      this.log.warn('Matter is on for this bridge, but no appliance is shown through it, so its Matter side runs for nothing. Either choose Matter for the appliances (plugin settings, Matter), or switch Matter off for this bridge in Homebridge (Child Bridge Settings).');
    }
    // Said once in a run, when the bridge has numbered the parts: which air conditioners the Home app draws by another part.
    const sayDrawn = () => {
      const wrong = this.saidDrawn ? [] : this.#drawnWrong();
      if (wrong.length) {
        this.saidDrawn = true;
        this.log.warn(`${wrong.map(([id, d]) => `[${d.entry.name ?? id}]`).join(' ')} Apple Home draws ${wrong.length === 1 ? 'this air conditioner' : 'these air conditioners'} as a fan or a switch: the climate part was made after the other parts. "Refresh the Home app" in the plugin settings (under Stability) puts it right, and says what that changes.`);
      }
    };
    const beat = () => { if (!this.stopping) { try { writeJson(this.paths.running, { at: Date.now(), pid: process.pid, liveOptions: true, matter: Boolean(this.matterSide), matterShown: shownNow(), drawnWrong: this.#drawnWrong().map(([id, d]) => d.entry.name ?? id) }); } catch { /* best effort */ } sayDrawn(); } };
    beat();
    this.beatNow = beat;
    const heart = setInterval(beat, HEARTBEAT_MS);
    // Once more shortly after the start: by then the bridge has numbered the parts, which is what the page shows from.
    const early = setTimeout(() => { this.retryTimers.delete(early); beat(); }, this.overrides.earlyBeatMs ?? 20_000);
    early.unref?.();
    this.retryTimers.add(early);
    heart.unref?.();
    this.retryTimers.add(heart);
    this.#watchConfig();
    this.#watchHomeRefresh();
    this.#watchClimateFirst();
    let entries = this.entries();
    try {
      rememberNames(this.paths.names, entries); // so an appliance removed later comes back with its name
    } catch { /* remembered at the next start or save */ }

    // Known appliances come back immediately from the cache, before any
    // network or Python work, so a slow or offline start never removes them.
    const all = entries;
    // What each saved accessory holds before it is built: a part gone after the build was turned off.
    const partsOf = (accessory) => new Set(accessory.services.map((s) => `${s.UUID}:${s.subtype ?? ''}`));
    const before = new Map([...this.cached].map(([uuid, accessory]) => [uuid, partsOf(accessory)]));
    // The part each saved accessory starts with: an air conditioner whose climate part is put first is saved again.
    const faceOf = (accessory) => { const f = accessory.services[1]; return f ? `${f.UUID}:${f.subtype ?? ''}` : ''; };
    const faces = new Map([...this.cached].map(([uuid, accessory]) => [uuid, faceOf(accessory)]));
    const tvs = all.filter((e) => e.type === 'tv');
    const soundbars = all.filter((e) => e.type === 'soundbar');
    entries = all.filter((e) => e.type !== 'tv' && e.type !== 'soundbar');
    for (const entry of entries) {
      if (entry.id) {
        // An appliance shown over Matter alone is not among what Homebridge kept for HomeKit: it is
        // built from its last reading, so it is over Matter from the first moment, as HomeKit's are.
        const uuid = this.api.hap.uuid.generate(UUID_NAMESPACE + entry.id);
        const last = !this.cached.has(uuid) && this.#via(entry) === 'matter' ? readJson(snapshotFile(this.paths, entry.id)) : null;
        const known = last?.identity && last?.resources ? describeDevice(last.identity, last.resources) : null;
        const usable = known && (known.kind === 'airConditioner' || known.support === 'experimental');
        this.#attach(entry, entry.id, usable ? { identity: last.identity, resources: last.resources, port: entry.port ?? null, restored: true } : null);
      }
    }
    const refaced = [...faces].map(([uuid, face]) => [this.cached.get(uuid), face])
      // Only an air conditioner whose climate part moved up: a first part gone with its option is not this.
      .filter(([accessory, face]) => accessory && this.registered.has(accessory.UUID) && faceOf(accessory) !== face
        && /:sl-(heaterCooler|thermostat)$/.test(faceOf(accessory)) && !/:sl-(heaterCooler|thermostat)$/.test(face)).map(([accessory]) => accessory);
    if (refaced.length) {
      this.log.info(`${refaced.map((a) => `[${a.displayName}]`).join(' ')} the climate part is now the first part of the accessory, so the Home app draws it as an air conditioner.`);
      this.#homeKit(refaced);
    }
    this.#sweepMatter(); // also when nothing is shown over Matter any more
    for (const entry of tvs) {
      this.#attachTv(entry);
    }
    for (const entry of soundbars) {
      this.#attachSoundbar(entry);
    }
    try {
      // Switched off means gone: nothing of the iPhone-remote option is left behind.
      pruneAppleRemote(this.paths.appleRemote, tvs.filter((e) => e.id && e.appleRemote === true).map((e) => e.id));
    } catch { /* best effort */ }
    try {
      pruneSetup(this.paths.tvSetup, tvs.filter((e) => e.id && e.tvMode !== 'switches').map((e) => e.id));
    } catch { /* best effort */ }
    // A TV with no switch, key sequence or volume slider keeps nothing in the bridge.
    this.#pruneAccessories(all.filter((e) => !(e.type === 'tv' && switchesOf(e).length === 0 && sequencesOf(e).length === 0 && e.tvVolumeSlider !== true)));
    // All of the above ran before the first wait, so Homebridge shows the bridge without the parts
    // turned off. The Home app may still hold its own copy of them: it is asked to read again.
    const removedParts = [...before].some(([uuid, parts]) => {
      const now = this.cached.get(uuid);
      return now && [...parts].some((key) => !partsOf(now).has(key));
    });
    if (removedParts) {
      this.#refreshSoon('parts were removed at start');
    }

    if (!entries.length && tvs.length) {
      return; // TVs need no Python runtime
    }

    if (!entries.length) {
      this.log.info('No appliances configured yet. Open the plugin settings and add an IP address.');
      return;
    }

    // Air conditioners on the older TCP 8888 interface (experimental) are spoken to from this
    // process: they need no engine, and the engine never sees them.
    const older = entries.filter((e) => e.protocol === RAC);
    entries = entries.filter((e) => e.protocol !== RAC);
    older.forEach((entry, i) => {
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        this.#bringUp(entry, 0);
      }, i * 500);
      timer.unref?.();
      this.retryTimers.add(timer);
    });
    if (!entries.length) {
      return;
    }

    await this.#connect(entries, 0);
  }

  /** Start the helper and connect; a failed start is retried, since its usual
   * cause (no internet for the first download, a slow disk) passes on its own. */
  async #connect(entries, attempt) {
    if (this.stopping) {
      return;
    }
    try {
      this.helper = await this.#startHelper();
    } catch (err) {
      if (this.stopping) {
        return;
      }
      const steps = this.overrides.helperRetryMs ?? HELPER_RETRY_MS;
      const delay = steps[Math.min(attempt, steps.length - 1)];
      this.log.error(`${err.message}${err.detail ? `\n${err.detail}` : ''}`);
      this.log.error(`The plugin cannot talk to appliances until this is fixed. Trying again in ${Math.round(delay / 1000)}s. See "Requirements" in the README.`);
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        this.#connect(entries, attempt + 1);
      }, delay);
      timer.unref?.();
      this.retryTimers.add(timer);
      return;
    }
    if (this.stopping) {
      await this.helper.stop();
      return;
    }
    for (const device of this.devices.values()) {
      if (device.entry?.protocol !== RAC) {
        device.link.attachHelper(this.helper);
      }
    }
    // One after another, a second apart: six appliances asked for a secure
    // session in the same instant often refuse the first attempt.
    // And not straight away: an appliance whose previous session was closed a
    // second ago (a restart) may still be letting go of it.
    const gap = this.overrides.startGapMs ?? START_GAP_MS;
    const settle = this.overrides.startSettleMs ?? START_SETTLE_MS;
    entries.forEach((entry, i) => {
      const wait = settle + i * gap;
      if (!wait) {
        this.#bringUp(entry, 0);
        return;
      }
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        this.#bringUp(entry, 0);
      }, wait);
      timer.unref?.();
      this.retryTimers.add(timer);
    });
  }

  /** The side that speaks to air conditioners on the older TCP 8888 interface; made on first use. */
  /**
   * How every air conditioner is shown: as an air conditioner (fan speed, swing and filter inside its
   * page) or as a thermostat. Chosen once for all of them in the general settings. Not chosen yet: a
   * home whose air conditioners are already in Apple Home as thermostats keeps them so, so an update
   * never breaks its automations; a new setup gets the air conditioner.
   */
  #acStyle() {
    if (this.acStyleNow) {
      return this.acStyleNow;
    }
    const asked = this.config.acStyle;
    const { Service } = this.api.hap;
    const legacy = [...this.cached.values()].some((a) => a.getServiceById?.(Service.Thermostat, 'sl-thermostat'));
    this.acStyleNow = asked === 'thermostat' || asked === 'heaterCooler' ? asked : legacy ? 'thermostat' : 'heaterCooler';
    try {
      writeJson(this.paths.acStyle, { style: this.acStyleNow, chosen: asked === 'thermostat' || asked === 'heaterCooler', fromBefore: legacy && !asked });
    } catch { /* the settings page then shows the choice as saved */ }
    return this.acStyleNow;
  }

  #racHelper() {
    this.rac ??= this.overrides.createRacHelper?.(this.paths) ?? new RacHelper({ paths: this.paths, log: this.log });
    return this.rac;
  }

  async #startHelper() {
    if (this.overrides.createHelper) {
      const helper = this.overrides.createHelper(this.paths);
      await helper.start();
      return helper;
    }
    const spawn = await helperSpawn(this.paths, this.config, (m) => this.log.info(m));
    this.engineInUse = spawn.engine;
    this.log.info(`Engine: ${spawn.engine === 'javascript' ? 'JavaScript (no Python)' : 'Python'}.`);
    const helper = new HelperClient({ command: spawn.command, args: spawn.args, env: spawn.env, log: this.log });
    await helper.start();
    return helper;
  }

  /** Connect one configured entry, retrying with backoff while it is unknown. */
  async #bringUp(entry, attempt) {
    if (this.stopping) {
      return;
    }
    const known = entry.id ? this.devices.get(entry.id) : null;
    if (known) {
      // Identity is already known: the helper keeps reconnecting on its own.
      known.link.open().catch((err) => this.log.debug(`open failed: ${err.message}`));
      return;
    }
    try {
      const older = entry.protocol === RAC;
      const helper = older ? this.#racHelper() : this.helper;
      const probe = await helper.request('probe', { host: entry.host, port: entry.port, ...(older ? { id: entry.id ?? null, caps: entry.racCaps ?? null } : {}) }, 180_000);
      const deviceId = stableDeviceId(probe.identity);
      if (!deviceId) {
        throw Object.assign(new Error('The appliance did not report a stable device id.'), { code: 'no_identity' });
      }
      if (entry.id && entry.id !== deviceId) {
        throw Object.assign(new Error('A different appliance answered at this address. Update the IP address in the plugin settings.'),
          { code: 'identity_mismatch' });
      }
      const described = describeDevice(probe.identity, probe.resources);
      if (described.kind !== 'airConditioner' && described.support !== 'experimental') {
        this.log.warn(`${entry.host}: found a ${described.kind} (${described.model ?? 'unknown model'}). `
          + 'This version has no HomeKit accessory for it; the device is listed in the plugin settings for diagnostics.');
        writeJson(snapshotFile(this.paths, deviceId), this.#snapshot(entry, deviceId, probe, false));
        return;
      }
      if (this.devices.has(deviceId)) {
        this.log.warn(`${entry.host}: this is the same appliance as ${this.devices.get(deviceId).entry.host}. Skipping the duplicate entry.`);
        return;
      }
      const device = this.#attach({ ...entry, port: probe.port }, deviceId, probe);
      await device.link.open();
    } catch (err) {
      if (this.stopping) {
        return;
      }
      const delay = RETRY_STEPS_MS[Math.min(attempt, RETRY_STEPS_MS.length - 1)];
      this.log.warn(`${entry.host}: ${err.message} Retrying in ${Math.round(delay / 1000)}s.`);
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        this.#bringUp(entry, attempt + 1);
      }, delay);
      this.retryTimers.add(timer);
    }
  }

  /**
   * Keep the readings file for the settings page without wearing the disk:
   * HomeKit is updated at once, the file a moment later. Changed readings are
   * saved within seconds, unchanged ones only refresh the file once a minute.
   */
  #saveSnapshot(deviceId, build, resources) {
    this.snapshots ??= new Map();
    const slot = this.snapshots.get(deviceId) ?? {};
    const text = JSON.stringify(resources);
    const head = headline(resources);
    const changed = text !== slot.saved;
    const shown = head !== slot.savedHead;
    slot.build = build;
    slot.text = text;
    slot.head = head;
    const due = shown ? Math.max(Date.now() + SNAPSHOT_CHANGED_MS, (slot.writtenAt ?? 0) + SNAPSHOT_CHANGED_GAP_MS)
      : Date.now() + (changed ? SNAPSHOT_DETAIL_MS : SNAPSHOT_SAME_MS);
    if (slot.timer && slot.due <= due) {
      this.snapshots.set(deviceId, slot);
      return;
    }
    clearTimeout(slot.timer);
    slot.due = slot.first === undefined ? Date.now() : due;
    slot.first = false;
    slot.timer = setTimeout(() => this.#flushSnapshot(deviceId), Math.max(0, slot.due - Date.now()));
    slot.timer.unref?.();
    this.snapshots.set(deviceId, slot);
  }

  /** The stability figures on disk: at once when the last write is a minute old, else when it is. */
  #saveStability(state) {
    this.stabilityState = state;
    if (this.stabilityTimer) {
      return;
    }
    const wait = (this.stabilityWrittenAt ?? 0) + SamsungLocalPlatform.stabilityGapMs - Date.now();
    if (wait <= 0) {
      this.#flushStability();
      return;
    }
    this.stabilityTimer = setTimeout(() => this.#flushStability(), wait);
    this.stabilityTimer.unref?.();
  }

  #flushStability() {
    clearTimeout(this.stabilityTimer);
    this.stabilityTimer = null;
    if (!this.stabilityState) {
      return;
    }
    try {
      writeJson(this.paths.stability, this.stabilityState);
    } catch { /* figures are best effort */ }
    this.stabilityState = null;
    this.stabilityWrittenAt = Date.now();
  }

  #flushSnapshot(deviceId) {
    const slot = this.snapshots?.get(deviceId);
    if (!slot?.timer) {
      return;
    }
    clearTimeout(slot.timer);
    slot.timer = null;
    try {
      writeJson(snapshotFile(this.paths, deviceId), slot.build());
      slot.writtenAt = Date.now();
      slot.saved = slot.text;
      slot.savedHead = slot.head;
    } catch (err) {
      this.log.debug(`could not save readings: ${err.message}`);
    }
  }

  #dropPendingSnapshot(deviceId) {
    const slot = this.snapshots?.get(deviceId);
    if (slot?.timer) {
      clearTimeout(slot.timer);
      slot.timer = null;
    }
  }

  #snapshot(entry, deviceId, source, online) {
    return {
      deviceId,
      host: entry.host,
      configHost: entry.configHost ?? entry.host,
      mac: entry.mac ?? null,
      name: entry.name ?? null,
      protocol: entry.protocol ?? null,
      identity: source?.identity ?? null,
      resources: source?.resources ?? null,
      online,
      // Measured the same way for both engines, so they can be compared.
      commandMs: this.devices.get(deviceId)?.link.commandMs ?? null,
      readMs: this.devices.get(deviceId)?.link.readMs ?? null,
      pushes: this.devices.get(deviceId)?.link.pushes ?? null,
      engine: this.engineInUse ?? null,
      updatedAt: Date.now(),
    };
  }

  /** A soundbar over its IP control (2.0.32, issue #11): one accessory in the bridge, kept between starts. */
  #attachSoundbar(entry) {
    if (!entry.id || !entry.host) {
      return;
    }
    const name = String(entry.name || '').trim() || 'Samsung Soundbar';
    const uuid = this.api.hap.uuid.generate(UUID_NAMESPACE + entry.id);
    let accessory = this.cached.get(uuid);
    if (!accessory) {
      accessory = new this.api.platformAccessory(name, uuid, this.api.hap.Categories.SPEAKER);
    } else {
      this.#rename(accessory, name);
    }
    accessory.context.deviceId = entry.id;
    accessory.context.kind = 'soundbar';
    accessory.context.model = entry.model ?? accessory.context.model ?? null;
    const client = new SoundbarClient({
      host: entry.host,
      token: (readJson(this.paths.soundbarTokens) ?? {})[entry.id] ?? null,
      saveToken: (token) => {
        try {
          writeJson(this.paths.soundbarTokens, { ...(readJson(this.paths.soundbarTokens) ?? {}), [entry.id]: token });
        } catch (err) {
          this.log.debug(`could not save the soundbar token: ${err.message}`);
        }
      },
      ...(this.overrides.soundbarClient ?? {}),
    });
    const handler = new SoundbarAccessory({ api: this.api, log: this.log, accessory, entry, name, client, ...(this.overrides.soundbar ?? {}) });
    const via = this.#via(entry);
    this.cached.set(accessory.UUID, accessory);
    const moved = this.#homeKit([accessory], via !== 'matter');
    if (moved.added) {
      this.log.info(`Added "${name}" (soundbar, over its IP control).`);
    }
    if (this.matterSide) {
      this.matterSide.show(entry.id, via !== 'homekit' ? { name, accessory, online: () => handler.online, group: entry.matterGroup !== false } : null)
        .catch((err) => this.log.warn(`[${name}] Matter: ${err.message} HomeKit is not affected.`));
      handler.onChange(() => this.matterSide.touch(entry.id));
      this.#sweepMatter();
    }
    handler.start();
    this.soundbars ??= [];
    this.soundbars.push(handler);
  }

  /** A TV talks its own protocol: no Python helper, no OCF session. */
  #attachTv(entry) {
    if (!entry.id) {
      this.log.warn(`${entry.host}: this TV has not been paired yet. Open the plugin settings, press Test & discover and follow the steps.`);
      return;
    }
    const mode = entry.tvMode === 'switches' ? 'switches' : 'tile';
    const name = String(entry.name || '').trim() || 'Samsung TV';
    const switches = switchesOf(entry);
    const sequences = sequencesOf(entry);
    const volumeSlider = entry.tvVolumeSlider === true;
    const mark = (acc) => {
      acc.context.deviceId = entry.id;
      acc.context.kind = 'tv';
      acc.context.model = entry.model ?? acc.context.model ?? null;
      return acc;
    };
    // The TV tile: its own accessory, made anew at every start (Apple requires it to be added on its own).
    const accessory = mode === 'tile'
      ? mark(new this.api.platformAccessory(name, this.api.hap.uuid.generate(UUID_NAMESPACE + entry.id + ':tv'), this.api.hap.Categories.TELEVISION))
      : null;
    // The switches chosen for automations: one accessory inside the bridge, kept by Homebridge between starts.
    let switchAccessory = null;
    let fresh = false;
    if (switches.length || sequences.length || volumeSlider) {
      const uuid = this.api.hap.uuid.generate(UUID_NAMESPACE + entry.id);
      switchAccessory = this.cached.get(uuid);
      fresh = !switchAccessory;
      if (fresh) {
        switchAccessory = new this.api.platformAccessory(name, uuid, this.api.hap.Categories.SWITCH);
      } else {
        this.#rename(switchAccessory, name);
      }
      mark(switchAccessory);
    }
    const tokens = readJson(this.paths.tvTokens) ?? {};
    const handler = new TvAccessory({
      api: this.api, log: this.log, accessory, switchAccessory, switches, volumeSlider, sequences, name, entry, token: tokens[entry.id] ?? null,
      saveToken: (token) => {
        try {
          writeJson(this.paths.tvTokens, { ...(readJson(this.paths.tvTokens) ?? {}), [entry.id]: token });
        } catch (err) {
          this.log.debug(`could not save the TV token: ${err.message}`);
        }
      },
      libraryRoots: [this.api.user.storagePath()],
      reportsPower: Boolean((readJson(this.paths.tvFacts) ?? {})[entry.id]?.reportsPower),
      screenPortSeen: Boolean((readJson(this.paths.tvFacts) ?? {})[entry.id]?.screenPortSeen),
      pointer: (readJson(this.paths.tvFacts) ?? {})[entry.id]?.pointer ?? null,
      onAllowed: (allowed) => {
        try {
          const facts = readJson(this.paths.tvFacts) ?? {};
          writeJson(this.paths.tvFacts, { ...facts, [entry.id]: { ...facts[entry.id], allowed } });
        } catch { /* learned again at the next press */ }
      },
      onPointer: (pointer) => {
        try {
          const facts = readJson(this.paths.tvFacts) ?? {};
          writeJson(this.paths.tvFacts, { ...facts, [entry.id]: { ...facts[entry.id], pointer } });
        } catch { /* learned again at the next reading */ }
      },
      onScreenPortSeen: () => {
        try {
          const facts = readJson(this.paths.tvFacts) ?? {};
          writeJson(this.paths.tvFacts, { ...facts, [entry.id]: { ...facts[entry.id], screenPortSeen: true } });
        } catch { /* learned again after the next start */ }
      },
      onReportsPower: () => {
        try {
          const facts = readJson(this.paths.tvFacts) ?? {};
          writeJson(this.paths.tvFacts, { ...facts, [entry.id]: { ...facts[entry.id], reportsPower: true } });
        } catch { /* learned again after the next start */ }
      },
      ...(this.overrides.tv ?? {}),
    });
    if (entry.appleRemote === true) {
      handler.enableAppleRemote({ file: this.paths.appleRemote, name: mode === 'tile' ? `${name} +` : name, pin: entry.appleRemotePin,
        // A TV that says it takes no pointer keeps the arrows, whatever was chosen before.
        touch: (readJson(this.paths.tvFacts) ?? {})[entry.id]?.pointer === false ? 'arrows' : entry.appleRemoteTouch, ...(this.overrides.appleRemote ?? {}) })
        .then((phone) => {
          // How each opening went and how fast the first press reached the TV, for the stability report.
          this.stabilityNames.add(name);
          phone.on('opened', (figures) => this.drops.remoteOpened(name, figures));
          phone.on('firstKey', (figures) => this.drops.remoteKey(name, figures));
          phone.on('unopened', () => this.drops.remoteUnopened(name));
        })
        .catch((err) => this.log.warn(`[${name}] the iPhone remote option could not start: ${err.message}`));
    }
    if (accessory) {
      keepPort({ accessory, deviceId: entry.id, file: this.paths.tvFacts, log: this.log }); // the same port after every restart
      this.api.publishExternalAccessories(PLUGIN_NAME, [accessory]);
      this.log.debug?.(`"${name}" is published as a TV. Add it in the Home app: + → Add Accessory → More options. Its code is on the plugin settings page, beside the TV.`);
      trackSetup({ accessory, deviceId: entry.id, name, file: this.paths.tvSetup, timers: this.retryTimers, log: this.log });
    }
    const via = this.#via(entry);
    if (switchAccessory) {
      // Kept under its identifier even while out of HomeKit, so it is not taken for a leftover.
      this.cached.set(switchAccessory.UUID, switchAccessory);
      const moved = this.#homeKit([switchAccessory], via !== 'matter');
      if (moved.added) {
        this.log.info(`Added "${name}" (TV switches: ${[...switches, ...sequences.map((q) => q.name), ...(volumeSlider ? ['volume slider'] : [])].join(', ')}).`);
      }
    }
    if (this.matterSide) {
      // Over Matter: its switches and volume slider as in HomeKit, and the TV itself for the systems
      // that have one over Matter (a player and a speaker). The TV tile is HomeKit's own and stays.
      const tv = handler.matter;
      const keys = [entry.id, `${entry.id}:player`];
      const warn = (err) => this.log.warn(`[${name}] Matter: ${err.message} HomeKit is not affected.`);
      this.matterSide.show(keys[0], via !== 'homekit' && switchAccessory
        ? { name, accessory: switchAccessory, online: () => true, group: entry.matterGroup !== false } : null).catch(warn);
      this.matterSide.show(keys[1], via !== 'homekit'
        ? { name, accessory: null, online: () => true, whole: true, model: entry.model ?? 'TV', parts: tvParts(this.api.matter, tv, name) } : null).catch(warn);
      tv.onChange(() => keys.forEach((key) => this.matterSide.touch(key)));
      this.#sweepMatter();
    }
    this.tvs ??= [];
    this.tvs.push(handler);
  }

  /**
   * Accessories that belong to an appliance: one per group of switches (a washer's spin levels, say),
   * so Apple Home shows each group as one tile. They come and go with the option that asks for them.
   */
  #groups(deviceId, entry) {
    const uuidOf = (id) => this.api.hap.uuid.generate(`${UUID_NAMESPACE}${deviceId}:${id}`);
    // Over Matter the group is shown with its appliance, once the appliance is known here.
    const again = () => { if (this.devices.has(deviceId)) { this.#showMatter(deviceId); } };
    return {
      get: (id, name) => {
        const uuid = uuidOf(id);
        let accessory = this.cached.get(uuid);
        if (!accessory) {
          accessory = new this.api.platformAccessory(accessoryName(name), uuid, this.api.hap.Categories.SWITCH);
          this.cached.set(uuid, accessory);
        }
        accessory.context.groupOf = deviceId;
        return accessory;
      },
      publish: (id) => {
        const accessory = this.cached.get(uuidOf(id));
        if (accessory) {
          this.#homeKit([accessory], this.#via(entry) !== 'matter');
          again();
        }
      },
      drop: (id) => {
        const uuid = uuidOf(id);
        const accessory = this.cached.get(uuid);
        if (accessory) {
          this.cached.delete(uuid);
          this.#homeKit([accessory], false);
          again();
        }
      },
    };
  }

  /**
   * A washer's or dryer's second compartment (FlexWash, FlexDry): an accessory of its own beside the
   * appliance, read only. Made when the appliance first reports one, and kept with the appliance.
   */
  #compartment(device, deviceId, name) {
    const { entry, link, accessory: main } = device;
    const uuid = this.api.hap.uuid.generate(`${UUID_NAMESPACE}${deviceId}:top`);
    const topName = accessoryName(`${name} Top`);
    const make = () => {
      if (device.top || this.stopping) {
        return;
      }
      let accessory = this.cached.get(uuid);
      const resources = topResources(link.resources ?? main.context.resources);
      if (!accessory && !resources) {
        return;
      }
      if (accessory) {
        this.#rename(accessory, topName);
      } else {
        accessory = new this.api.platformAccessory(topName, uuid, this.api.hap.Categories.OTHER);
        accessory.context.resources = resources;
        this.cached.set(uuid, accessory);
        this.log.info(`[${name}] reports a second compartment; it is shown as "${topName}", read only.`);
      }
      accessory.context.groupOf = deviceId;
      accessory.context.deviceId = deviceId;
      accessory.context.family = 'laundry';
      const handler = new WasherAccessory({
        api: this.api, log: this.log, accessory, link: new PartLink(link, topResources), displayName: topName,
        features: partFeatures(entry.features), cycleStyle: entry.cycleStyle, switchShape: entry.switchShape, part: true,
      });
      device.top = { accessory, handler };
      link.off('update', make);
      this.#homeKit([accessory], this.#via(entry) !== 'matter');
      this.#showMatter(deviceId);
    };
    make();
    if (!device.top) {
      link.on('update', make);
    }
  }

  /** Create (or reuse) the accessory and link for one appliance. */
  #attach(entry, deviceId, probe) {
    const uuid = this.api.hap.uuid.generate(UUID_NAMESPACE + deviceId);
    let accessory = this.cached.get(uuid);
    const described = probe ? describeDevice(probe.identity, probe.resources) : null;
    const model = described ? described.model : accessory?.context.model;
    const kind = described?.kind ?? accessory?.context.kind ?? 'airConditioner';
    // The accessory that carries it. Kept with the accessory, so a restart while the
    // appliance is away builds the same one.
    const family = described ? familyOf(kind, described) : (accessory?.context.family ?? familyOf(kind));
    const laundry = family === 'laundry';
    const { Categories } = this.api.hap;
    const category = { ac: Categories.AIR_CONDITIONER, laundry: Categories.OTHER }[family]
      ?? { airPurifier: Categories.AIR_PURIFIER, dehumidifier: Categories.AIR_DEHUMIDIFIER }[kind] ?? Categories.OTHER;
    const name = accessoryName(entry.name || accessory?.context.baseName || model);
    let fresh = false;
    if (!accessory) {
      if (!probe) {
        // Configured id with nothing cached: wait for the first real contact.
        return null;
      }
      accessory = new this.api.platformAccessory(name, uuid, category);
      fresh = true;
    }
    if (!fresh) {
      this.#rename(accessory, name);
    }
    accessory.context.deviceId = deviceId;
    accessory.context.kind = kind;
    accessory.context.family = family;
    accessory.context.baseName = entry.name || accessory.context.baseName || model || null;
    accessory.context.model = model ?? accessory.context.model ?? null;
    if (probe) {
      accessory.context.resources = probe.resources;
    }

    const link = new DeviceLink({
      helper: entry.protocol === RAC ? this.#racHelper() : this.helper,
      key: deviceId,
      host: entry.host,
      port: entry.port ?? null,
      mac: entry.mac ?? null,
      expectedDi: deviceId,
      pollInterval: pollSeconds(this.config.pollInterval),
      push: this.config.pushUpdates !== false,
      // Looking for an appliance that changed address sends one small question to
      // every address of the home network; the owner can switch that off.
      follow: this.config.followAddress !== false,
      ...(entry.protocol === RAC && entry.racCaps ? { caps: entry.racCaps } : {}),
      ...(laundry ? { graceMs: DeviceLink.laundryGraceMs } : {}),
      log: this.log,
    });
    const handler = family === 'appliance'
      ? new ApplianceAccessory({ api: this.api, log: this.log, accessory, link, displayName: name, features: entry.features, kind })
      : laundry
      ? new WasherAccessory({ api: this.api, log: this.log, accessory, link, displayName: name, features: entry.features, cycleStyle: entry.cycleStyle, switchShape: entry.switchShape, groups: this.#groups(deviceId, entry) })
      : new AcAccessory({ api: this.api, log: this.log, accessory, link, displayName: name, features: entry.features, style: this.#acStyle(), tempStep: entry.tempStep });
    link.on('retried', (path, accepted) => {
      this.log.info(`[${name}] the appliance answered 4.00 to "${path}"; asked again: ${accepted ? 'accepted' : 'refused again'}.`);
    });
    link.on('unread', (path, overtaken) => {
      this.log.info(overtaken
        ? `[${name}] the appliance answered 4.00 to "${path}"; a newer command was waiting, so that one goes now and this one is not sent again.`
        : `[${name}] the appliance answered 4.00 to "${path}" and sent no reading after it; not sent again, so it does not beep twice.`);
    });
    link.on('confirmed', (path) => {
      this.log.info(`[${name}] the appliance answered 4.00 to "${path}", but its state shows the command was carried out; not sent again.`);
    });
    link.on('update', (resources) => {
      this.#saveSnapshot(deviceId, () => this.#snapshot(entry, deviceId, { identity: link.identity, resources }, true), resources);
    });
    link.on('address', ({ host, mac, from }) => {
      if (from && from !== host) {
        this.log.info(`[${name}] found at a new address: ${from} → ${host}. Following it; the settings can stay as they are.`);
      }
      entry.host = host;
      entry.mac = mac ?? entry.mac;
      this.#rememberAddress(deviceId, entry, { host, mac });
    });
    // Say once whether the appliance delivers push updates, so a slow
    // reaction to the remote can be explained from the log.
    const pushCheck = setTimeout(() => {
      if (link.online && this.config.pushUpdates !== false) {
        if (link.pushes > 0) { // the usual case: only the exception is worth a line
          this.log.debug?.(`[${name}] push updates are arriving from the appliance.`);
        } else {
          this.log.info(`[${name}] no push updates received so far; changes made at the appliance show up at the polling interval (${link.pollInterval}s).`);
        }
      }
    }, 120_000);
    pushCheck.unref?.();
    this.retryTimers.add(pushCheck);
    this.stabilityNames.add(name);
    this.drops.expect(name);
    link.on('commandOutcome', (outcome) => this.drops.command(name, outcome));
    link.on('pause', (ms) => this.drops.pause(name, ms));
    link.on('answered', (ms) => this.drops.answered(name, ms));
    link.on('availability', (online) => {
      if (!this.stopping) {
        this.drops.note(name, online);
      }
      if (online) {
        this.#rememberAddress(deviceId, entry, { host: link.host, mac: link.mac, port: link.port });
        const tm = link.timing;
        if (tm) {
          const s = (ms) => (ms / 1000).toFixed(1);
          this.log.debug?.(tm.sessionMs === undefined
            ? `[${name}] connection took ${s(tm.totalMs)}s.`
            : `[${name}] connection took ${s(tm.totalMs)}s (secure session ${s(tm.sessionMs)}s, port ${tm.port}; identity ${s(tm.identityMs)}s; first reading ${s(tm.readingMs)}s).`);
          link.timing = null;
        }
      }
      if (!online) {
        this.#dropPendingSnapshot(deviceId);
        writeJson(snapshotFile(this.paths, deviceId),
          { ...this.#snapshot(entry, deviceId, { identity: link.identity, resources: link.resources ?? accessory.context.resources }, false), error: link.lastError?.code ?? null });
      }
    });

    const via = this.#via(entry);
    // Kept under its identifier even while out of HomeKit, so it is not taken for a leftover.
    this.cached.set(uuid, accessory);
    const moved = this.#homeKit([accessory], via !== 'matter');
    if (moved.added) {
      this.log.info(`Added "${name}" (${shortId(deviceId)}).`);
    } else if (fresh && via === 'matter' && !probe?.restored) {
      this.log.info(`Added "${name}" (${shortId(deviceId)}), shown over Matter alone.`);
    } else if (moved.removed) {
      this.log.info(`"${name}" is shown over Matter alone: it left HomeKit.`);
      this.#refreshSoon('an appliance was moved to Matter alone');
    } else if (!fresh) {
      this.log.debug?.(`Restored "${name}" (${shortId(deviceId)}) from cache.`);
    }
    const device = { link, handler, accessory, entry };
    this.devices.set(deviceId, device);
    if (via === 'matter') {
      // Groups of switches built with it follow it out of HomeKit.
      this.#homeKit(this.#accessoriesOf(deviceId), false);
    }
    if (laundry) {
      this.#compartment(device, deviceId, name);
    }
    if (this.matterSide) {
      this.#showMatter(deviceId);
      link.on('update', () => {
        if (device.matterWaits) {
          this.#showMatter(deviceId); // the first reading: now there is a climate to show
        } else {
          device.matterKeys?.forEach((key) => this.matterSide.touch(key));
        }
      });
      link.on('availability', (online) => device.matterKeys?.forEach((key) => { this.matterSide.reachable(key, online).catch(() => {}); }));
    }
    return device;
  }

  /**
   * Remove accessories only when the user removed or disabled the appliance
   * in the settings. An unreachable appliance is never removed.
   */
  #pruneAccessories(entries) {
    const allIdsKnown = entries.every((e) => e.id);
    if (!allIdsKnown && this.config.removeUnconfigured !== true) {
      // An entry without an id may be one of the cached accessories.
      return;
    }
    const wanted = new Set(entries.filter((e) => e.id).map((e) => this.api.hap.uuid.generate(UUID_NAMESPACE + e.id)));
    for (const [uuid, accessory] of this.cached) {
      // A group of switches stays as long as the appliance it belongs to stays.
      const owner = accessory.context?.groupOf;
      if (!wanted.has(owner ? this.api.hap.uuid.generate(UUID_NAMESPACE + owner) : uuid)) {
        this.#homeKit([accessory], false);
        this.cached.delete(uuid);
        this.log.info(`Removed "${accessory.displayName}" because it is no longer in the plugin settings.`);
      }
    }
  }

  /** Stop everything this plugin started. Nothing is left running. */
  async stop() {
    if (this.stopping) {
      return;
    }
    this.stopping = true;
    this.unwatchConfig?.();
    this.unwatchHomeRefresh?.();
    this.unwatchClimateFirst?.();
    for (const timer of this.retryTimers) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    for (const bar of this.soundbars ?? []) {
      bar.stop();
    }
    for (const tv of this.tvs ?? []) {
      tv.stop();
    }
    this.matterSide?.stop();
    for (const deviceId of this.snapshots?.keys() ?? []) {
      this.#flushSnapshot(deviceId);
    }
    this.#flushStability();
    const helper = this.helper;
    this.helper = null;
    if (helper) {
      await helper.stop();
    }
    await this.rac?.stop();
    fs.rmSync(this.paths.running, { force: true });
  }
}

/**
 * How often an appliance is read when no push update arrives. One reading takes one to two
 * seconds, so below 4 the next one starts almost as the last ends and a command waits behind it.
 */
export const MIN_POLL_S = 4;

/** The daily line on files written, then the count starts again. */
export function diskLine(now = Date.now()) {
  const w = diskWrites;
  const hours = Math.max(0.1, (now - w.since) / 3_600_000);
  const total = w.readings + w.heartbeat + w.other;
  const line = `files written in the last ${hours.toFixed(1)} h: ${total} (${Math.round(total / hours)} an hour; readings ${w.readings}, running check ${w.heartbeat}, other ${w.other}; ${(w.bytes / 1e6).toFixed(1)} MB).`;
  Object.assign(w, { readings: 0, heartbeat: 0, other: 0, bytes: 0, since: now });
  return line;
}
export const DEFAULT_POLL_S = 5;
export function pollSeconds(value) {
  const n = Number(value);
  return Math.min(300, Math.max(MIN_POLL_S, Number.isFinite(n) && n > 0 ? n : DEFAULT_POLL_S));
}
