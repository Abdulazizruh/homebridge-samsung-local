import fs from 'node:fs';
import path from 'node:path';
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';
import { describeDevice, diagnosticsDump, stableDeviceId } from '../src/capabilities/index.js';
import { HelperClient } from '../src/runtime/helperClient.js';
import { chosenEngine, DEFAULT_ENGINE, helperSpawn, VERSION as PLUGIN_VERSION } from '../src/runtime/engine.js';
import { PLATFORM_NAME } from '../src/settings.js';
import { ensureRuntime, findPython, runtimeStatus } from '../src/runtime/pythonRuntime.js';
import { ensureDir, folderSize, listSnapshots, pluginPaths, readJson, removePythonRuntime, wipePluginData, writeJson, bridgeRunning } from '../src/storage.js';
import { isOldIdentity, oldConfirmPin, oldEncryption, oldInstallCommand, oldRequestPin } from '../src/tv/oldRemote.js';
import { modelYear, pointerSupport, TizenRemote, tvInfo, tvInfoForDiagnostics, tvInfoPage } from '../src/tv/tizenClient.js';
import { SOUNDBAR_PORT, SoundbarClient } from '../src/soundbar/client.js';
import QRCode from 'qrcode-svg';
import { scanNetwork, tidyName } from '../src/scan.js';
import { rememberNames } from '../src/names.js';
import { matchDevices, mergeImports, readSmartThings } from '../src/smartthings.js';
import { PROTOCOL as RAC, RacHelper, arpMac, identityOf, keepCertificate, olderPluginEntries, racCredentials, racDetect, racRequest, requestToken, saveToken, toResources, tokenFor } from '../src/legacy/rac.js';

const OLD_PLUGIN = 'homebridge-smartthings-oauth';

class UiServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    this.paths = pluginPaths(this.homebridgeStoragePath);
    this.lastProbes = new Map();
    // Asked of an address that answers as a TV, to tell a soundbar apart (2.0.33).
    this.soundbarPort = SOUNDBAR_PORT;
    this.onRequest('/status', () => this.status());
    this.onRequest('/prepare', () => this.prepare());
    this.onRequest('/probe', (payload) => this.probe(payload));
    this.onRequest('/diagnostics', (payload) => this.diagnostics(payload));
    this.onRequest('/legacy-devices', () => this.legacyDevices());
    this.onRequest('/wipe', (payload) => Promise.resolve(this.wipe(payload)).finally(() => this.forgetRuntime()));
    this.onRequest('/saved-devices', () => this.savedDevices());
    this.onRequest('/tv-pair', (payload) => this.tvPair(payload));
    this.onRequest('/soundbar-check', (payload) => this.soundbarCheck(payload));
    this.onRequest('/tv-pin', (payload) => this.tvPin(payload));
    this.onRequest('/rac-pair', (payload) => this.racPair(payload));
    // What an earlier plugin for these units already holds; the tokens stay on this side.
    this.onRequest('/rac-importable', () => olderPluginEntries(this.homebridgeConfigPath, { ownPlatform: PLATFORM_NAME })
      .map((e) => ({ host: e.host, name: e.name, cert: Boolean(e.certFile && fs.existsSync(e.certFile)) })));
    this.onRequest('/rac-import', (payload) => this.racImport(payload));
    this.onRequest('/rac-detect', (payload) => this.racDetect(payload));
    this.onRequest('/tv-text', (payload) => this.tvText(payload));
    this.onRequest('/remove-runtime', () => this.removeRuntime());
    this.onRequest('/scan', (payload) => this.scan(payload));
    this.onRequest('/names', () => this.names());
    this.onRequest('/stability', () => this.stability());
    this.onRequest('/refresh-home', () => {
      // The running bridge watches this file and asks the Home app to read every accessory again.
      if (!bridgeRunning(this.paths)) {
        return { running: false };
      }
      writeJson(this.paths.homeRefresh, { at: Date.now() });
      return { running: true };
    });
    this.onRequest('/climate-first', () => {
      // The running bridge watches this file and makes the other parts of those air conditioners anew.
      if (!bridgeRunning(this.paths)) {
        return { running: false };
      }
      writeJson(this.paths.climateFirst, { at: Date.now() });
      return { running: true };
    });
    // Optional, one time: names and rooms from SmartThings, read with a token that is never stored.
    this.onRequest('/smartthings-import', async (payload) => {
      try {
        this.stProgress = { stage: 'connect', done: 0, total: 0 };
        const list = await readSmartThings(payload?.token, { onProgress: (p) => { this.stProgress = p; } });
        // Kept in the plugin's own folder, so a later scan can match an appliance that was off, without connecting again.
        // The token is not part of it.
        // A second import is joined with the first: nothing learned before is lost.
        const saved = { ...mergeImports(readJson(this.paths.smartthings), list), savedAt: Date.now() };
        ensureDir(this.paths.root);
        writeJson(this.paths.smartthings, saved);
        return saved;
      } catch (err) {
        throw new RequestError(err.message, { code: err.code ?? 'st_error' });
      }
    });
    this.onRequest('/smartthings-saved', () => {
      const saved = readJson(this.paths.smartthings);
      return saved && Array.isArray(saved.devices) ? saved : null;
    });
    // An appliance the owner set aside: remembered in the kept list, so it is not listed as missing again.
    this.onRequest('/smartthings-ignore', ({ stId, on } = {}) => {
      const saved = readJson(this.paths.smartthings);
      const dev = Array.isArray(saved?.devices) ? saved.devices.find((d) => d.stId && d.stId === stId) : null;
      if (!dev) { return { ok: false }; }
      if (on) { dev.ignored = true; } else { delete dev.ignored; }
      writeJson(this.paths.smartthings, saved);
      return { ok: true };
    });
    this.onRequest('/smartthings-forget', () => { fs.rmSync(this.paths.smartthings, { force: true }); return { ok: true }; });
    this.onRequest('/smartthings-progress', () => this.stProgress ?? null);
    this.onRequest('/smartthings-match', (payload) => matchDevices(
      Array.isArray(payload?.devices) ? payload.devices : [],
      Array.isArray(payload?.locals) ? payload.locals : [],
    ));
    this.onRequest('/remember-names', (payload) => ({ ok: Boolean(rememberNames(this.paths.names, payload?.devices ?? [])) }));
    this.ready();
  }

  fail(err) {
    throw new RequestError(err.message, {
      code: err.code ?? 'error',
      detail: err.detail ?? null,
      // Technical details for troubleshooting. Ports and DTLS outcomes only.
      technical: {
        triedPorts: err.triedPorts ?? null,
        discovery: err.details ?? null,
        diagnosis: err.diagnosis ?? null,
        raw: String(err.message ?? '').slice(0, 300),
      },
    });
  }

  /**
   * The last seven days of figures for each appliance, for the settings page and for a report
   * the owner may share: each appliance is named by its kind, a number and its model, never by the
   * name given here, and no address or device id is in it.
   */
  async stability() {
    const stored = readJson(this.paths.stability) ?? {};
    const config = { ...(await this.pluginConfig()), ...this.savedDevices() };
    const snaps = listSnapshots(this.paths);
    const devices = (config.devices ?? []).filter((d) => d && d.type !== 'tv' && d.type !== 'soundbar');
    const counter = {};
    const appliances = devices.map((d) => {
      const snap = snaps.find((x) => x.deviceId && x.deviceId === d.id) ?? snaps.find((x) => x.host === d.host);
      const kind = snap?.described?.kind ?? (snap?.resources ? describeDevice(snap.identity, snap.resources).kind : 'appliance');
      counter[kind] = (counter[kind] ?? 0) + 1;
      return { name: d.name ?? null, kind, n: counter[kind], model: snap?.resources ? describeDevice(snap.identity, snap.resources).model ?? null : null };
    });
    // TVs whose iPhone remote is on: how each opening went, named "TV 1", "TV 2" and by model.
    const tvs = (config.devices ?? []).filter((d) => d && d.type === 'tv' && d.appleRemote === true)
      .map((d, i) => ({ name: d.name ?? null, kind: 'tv', n: i + 1, model: typeof d.model === 'string' ? d.model : null }));
    const remote = (r) => (!r ? null : {
      unopened: r.unopened ?? 0, opens: r.opens ?? 0, first: r.first ?? 0, waited: r.waited ?? 0, again: r.again ?? 0, timed: r.timed ?? 0,
      feltAvgMs: r.timed ? Math.round(r.feltSumMs / r.timed) : null, feltMaxMs: r.timed ? r.feltMaxMs : null,
      readyAvgMs: r.timed ? Math.round(r.readySumMs / r.timed) : null,
      keys: r.keys ?? 0, keyAvgMs: r.keys ? Math.round(r.keySumMs / r.keys) : null, keyMaxMs: r.keys ? r.keyMaxMs : null, keysMissed: r.keysMissed ?? 0,
    });
    const day = (start, end, list, partial = false, remotes = {}, bridge = null) => ({
      start, end, partial,
      // The bridge itself: how often it started, and whether Matter was on for it (measured from 2.0.5).
      bridge: bridge ? { starts: bridge.starts ?? 0, matterStarts: bridge.matterStarts ?? 0, matter: Boolean(bridge.matter), shown: bridge.shown ?? 0 } : null,
      remotes: tvs.map((tv) => (tv.name ? remote(remotes?.[tv.name]) : null)),
      appliances: appliances.map((a) => {
        const e = a.name ? list?.[a.name] : null;
        if (!e) { return null; }
        return {
          connected: Boolean(e.connected), drops: e.drops ?? 0, longestMs: e.longestMs ?? 0, pauses: e.pauses ?? 0,
          commands: e.commands ?? 0, answerAvgMs: e.commands ? Math.round(e.answerSumMs / e.commands) : null, answerMaxMs: e.answerMaxMs ?? null,
          slow: e.slow ?? 0, notApplied: e.notApplied ?? 0, powerRetried: (e.retriedOk ?? 0) + (e.notCarried ?? 0), powerMissed: e.notCarried ?? 0,
        };
      }),
    });
    const days = [...(stored.history ?? []).map((h) => day(h.start, h.end, h.devices, false, h.remotes, h.bridge)),
      ...(Number.isFinite(stored.periodStart) ? [day(stored.periodStart, Date.now(), stored.devices, true, stored.remotes, stored.bridge)] : [])];
    return {
      generatedAt: Date.now(), version: PLUGIN_VERSION, engine: chosenEngine(config), node: process.version, arch: process.arch,
      pollInterval: config.pollInterval ?? 5,
      appliances: appliances.map(({ kind, n, model }) => ({ kind, n, model })),
      remotes: tvs.map(({ kind, n, model }) => ({ kind, n, model })),
      days,
    };
  }

  async status() {
    // Asked once while the settings are open, not at every refresh: finding Python starts a Python process,
    // and the size walks the whole runtime folder (over a thousand files, slow on a memory card).
    // Both are asked again after the runtime is prepared, removed or wiped.
    this.pythonFound ??= findPython().then((python) => ({ python, pythonError: null }),
      (err) => ({ python: null, pythonError: { code: err.code, message: err.message } }));
    const { python, pythonError } = await this.pythonFound;
    this.runtimeBytes ??= folderSize(this.paths.venv);
    const engine = chosenEngine(await this.pluginConfig());
    return {
      engine,
      version: PLUGIN_VERSION,
      defaultEngine: DEFAULT_ENGINE,
      // Megabytes the unused Python runtime still takes (also in every backup).
      pythonRuntimeMb: Math.round(this.runtimeBytes / 1e6),
      // The JavaScript engine has nothing to prepare.
      runtimeReady: engine === 'javascript' || runtimeStatus(this.paths).ready,
      python,
      pythonError,
      arch: process.arch,
      devices: listSnapshots(this.paths).map((snap) => this.present(snap)),
      tvSetup: this.tvSetup(),
      // How air conditioners are shown now, as the plugin decided at its last start.
      acStyle: readJson(this.paths.acStyle),
      // The running bridge applies an air conditioner's options as soon as they are saved (1.11.0).
      liveOptions: bridgeRunning(this.paths) && Boolean(readJson(this.paths.running)?.liveOptions),
      // Whether Matter is switched on for this plugin's bridge in Homebridge: the choice is offered only then.
      matter: bridgeRunning(this.paths) && Boolean(readJson(this.paths.running)?.matter),
      // Whether Homebridge is told which network interface to use (bridge.bind): without it the Matter
      // side of every bridge announces itself on all of them. null: the config file could not be read.
      matterBind: this.bindSet(),
      // Air conditioners the Home app draws by another part than their climate part (from the running bridge).
      drawnWrong: bridgeRunning(this.paths) ? (readJson(this.paths.running)?.drawnWrong ?? []) : [],
      // What the bridge did with the last settings saved: { at, devices: { id: { added, removed } }, later }.
      applied: readJson(this.paths.applied),
      // Whether each TV allows this plugin: what it last answered, else whether a key from it is kept.
      tvAllowed: (() => {
        const facts = readJson(this.paths.tvFacts) ?? {};
        const tokens = readJson(this.paths.tvTokens) ?? {};
        const ids = new Set([...Object.keys(facts), ...Object.keys(tokens)]);
        return Object.fromEntries([...ids].map((id) => [id, typeof facts[id]?.allowed === 'boolean' ? facts[id].allowed : (tokens[id] ? true : null)])
          .filter(([, v]) => v !== null));
      })(),
      // Whether each TV takes a pointer, as it said on its info page (absent until it has answered once).
      tvPointer: Object.fromEntries(Object.entries(readJson(this.paths.tvFacts) ?? {})
        .filter(([, v]) => typeof v?.pointer === 'boolean').map(([id, v]) => [id, v.pointer])),
      // Pairing code of each TV shown to the iPhone remote, and how many phones are paired.
      appleRemote: Object.fromEntries(Object.entries(readJson(this.paths.appleRemote) ?? {})
        .map(([id, v]) => [id, { pin: String(v?.pin ?? ''), phones: Object.keys(v?.clients ?? {}).length }])),
    };
  }

  /**
   * Look around the home network once, because the owner pressed the button.
   * TVs come back identified (their info page says what they are). Other
   * appliances come back as addresses only: reading what each one is opens a
   * session, which the page then does one appliance at a time through /probe.
   */
  async scan({ only } = {}) {
    try {
      const config = await this.pluginConfig();
      const hints = [...listSnapshots(this.paths).map((s) => s.host), ...(config.devices ?? []).map((d) => d.host)]
        .filter((h) => typeof h === 'string');
      const found = await scanNetwork({ hints, soundbarPort: this.soundbarPort, only: ['tv', 'ocf'].includes(only) ? only : null });
      return {
        networks: found.networks,
        asked: found.asked,
        alive: found.alive,
        appliances: found.appliances,
        older: found.older ?? [],
        tvs: found.tvs.map((tv) => this.presentTv(tv.host, { ...tv, name: tidyName(tv.name) })),
      };
    } catch (err) {
      return this.fail(err);
    }
  }

  /** Setup code of each TV tile, with the same code as a picture to scan. */
  tvSetup() {
    const out = {};
    for (const [deviceId, setup] of Object.entries(readJson(this.paths.tvSetup) ?? {})) {
      let svg = null;
      if (setup.uri) {
        try {
          svg = new QRCode({ content: setup.uri, width: 180, height: 180, padding: 3, ecl: 'M', join: true, container: 'svg-viewbox' }).svg();
        } catch { /* the digits are enough */ }
      }
      out[deviceId] = { pin: setup.pin, paired: Boolean(setup.paired), svg };
    }
    return out;
  }

  present(snap, source = 'snapshot') {
    const described = snap.resources ? describeDevice(snap.identity, snap.resources) : null;
    return {
      host: snap.host,
      configHost: snap.configHost ?? null,
      mac: snap.mac ?? null,
      name: snap.name ?? null,
      deviceId: snap.deviceId ?? (snap.identity ? stableDeviceId(snap.identity) : null),
      online: Boolean(snap.online),
      error: snap.error ?? null,
      commandMs: snap.commandMs ?? null,
      readMs: snap.readMs ?? null,
      pushes: snap.pushes ?? null,
      engine: snap.engine ?? null,
      updatedAt: snap.updatedAt ?? null,
      protocol: snap.protocol ?? snap.identity?.protocol ?? null,
      // An older air conditioner: what it supports, from the unit or from the owner's answers (1.9.16).
      racCaps: snap.resources?.['/legacy/reported/0']?.caps ?? null,
      source,
      described,
    };
  }

  /** The runtime changed: Python and its folder size are looked up again at the next status. */
  forgetRuntime() {
    this.pythonFound = null;
    this.runtimeBytes = null;
  }

  async prepare() {
    this.forgetRuntime();
    try {
      const result = await ensureRuntime(this.paths, { pythonPath: (await this.pluginConfig()).pythonPath });
      return { ok: true, installed: result.installed };
    } catch (err) {
      return this.fail(err);
    } finally {
      this.forgetRuntime(); // a status asked while it was being prepared measured it half-done
    }
  }

  /** Reads identity and resources for one address. Success means the
   * appliance answered an authenticated read, never just a ping. */
  async probe({ host } = {}) {
    if (typeof host !== 'string' || !/^[0-9a-zA-Z.: -]{3,253}$/.test(host.trim())) {
      throw new RequestError('Enter a valid IP address or MAC address.', { code: 'bad_host' });
    }
    host = host.trim();
    // A MAC address instead of an IP address: look up where it is now.
    const macDigits = host.replace(/[^0-9a-fA-F]/g, '');
    const typedMac = macDigits.length === 12 && /^[0-9a-fA-F:.\- ]+$/.test(host) && !/^\d{1,3}(\.\d{1,3}){3}$/.test(host)
      ? macDigits.toLowerCase().match(/../g).join(':') : null;
    if (typedMac) {
      const known = listSnapshots(this.paths).find((s) => s.mac === typedMac && s.host);
      host = known ? known.host : await this.locate(typedMac);
      if (known) {
        // The remembered address may be out of date: when the appliance does
        // not answer there, it is looked up again by its MAC address.
        try {
          return await this.probeHost(host, typedMac);
        } catch (err) {
          const fresh = await this.locate(typedMac).catch(() => null);
          if (!fresh || fresh === host) {
            throw err;
          }
          host = fresh;
        }
      }
    }
    return this.probeHost(host, typedMac);
  }

  async probeHost(host, typedMac = null) {
    // The running plugin already holds a session to this appliance: reuse its
    // latest reading instead of opening a second connection to the device.
    // Its file is written at once when what the page shows changes, and at least every ten minutes
    // otherwise (1.12.1): while the bridge runs, a file up to fifteen minutes old is its latest reading.
    const running = bridgeRunning(this.paths);
    const live = listSnapshots(this.paths).find((s) => s.host === host && s.online && Date.now() - s.updatedAt < (running ? 900_000 : 90_000));
    if (live) {
      return this.present(live, 'running-plugin');
    }
    // A TV answers on its own local channel and needs no Python runtime.
    const tv = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ? await tvInfo(host, { timeoutMs: 1500, soundbarPort: this.soundbarPort }) : null;
    if (tv) {
      // A MAC address typed by the owner is the interface the TV is really
      // connected with (it may be the cable, not Wi-Fi): waking uses that one.
      return this.presentTv(host, { ...tv, name: tidyName(tv.name), ...(typedMac ? { mac: typedMac } : {}) });
    }
    let helper;
    try {
      const spawn = await helperSpawn(this.paths, await this.pluginConfig());
      helper = new HelperClient({ command: spawn.command, args: spawn.args, env: spawn.env, restartDelaysMs: [] });
      helper.stopped = true; // one-shot: never auto-restart
      await helper.start();
      const result = await helper.request('probe', { host }, 180_000);
      // Kept in memory only, so a diagnostics file can be saved for an
      // appliance that is not (or cannot yet be) configured.
      this.lastProbes.set(host, { identity: result.identity, resources: result.resources });
      return this.present({
        host, mac: result.mac ?? typedMac ?? null, identity: result.identity, resources: result.resources, online: true, updatedAt: Date.now(),
      }, 'probe');
    } catch (err) {
      if (err.code === 'legacy_http') {
        // The older TCP 8888 interface (experimental): read it directly when it is paired already.
        // Awaited here: a refusal that came back while the helper below was still stopping went
        // unanswered, and ended the settings server ("custom UI server not available", issue #5).
        return await this.racProbe(host, err);
      }
      return this.fail(err);
    } finally {
      await helper?.stop();
    }
  }

  /** An air conditioner on the older TCP 8888 interface: its reading, once it has a token. */
  async racProbe(host, cause) {
    if (!tokenFor(this.paths, { host })?.token) {
      return this.fail(cause); // the page offers to pair it
    }
    try {
      // What the owner said the unit supports, from its entry in the settings (when the unit itself is silent).
      const entry = this.configDevices().find((d) => d?.protocol === RAC && d.host === host);
      const probe = await new RacHelper({ paths: this.paths }).request('probe', { host, caps: entry?.racCaps ?? null });
      this.lastProbes.set(host, { identity: probe.identity, resources: probe.resources });
      return this.present({ host, mac: probe.mac, identity: probe.identity, resources: probe.resources, online: true, updatedAt: Date.now(), protocol: RAC }, 'probe');
    } catch (err) {
      return this.fail(err);
    }
  }

  /**
   * Pair an air conditioner on the older TCP 8888 interface (experimental): ask for its token, which
   * it hands out once it is switched on with its remote, then read it once. The token is kept with
   * the plugin's credentials, never in the settings.
   */
  /**
   * Take over what an earlier plugin already holds for this air conditioner: its token, and a copy
   * of its certificate file kept in this plugin's own folder. That plugin and its settings are only read.
   */
  async racImport({ host } = {}) {
    const entry = olderPluginEntries(this.homebridgeConfigPath, { ownPlatform: PLATFORM_NAME }).find((e) => e.host === host);
    if (!entry) {
      throw new RequestError('No earlier plugin holds this air conditioner.', { code: 'not_found' });
    }
    try {
      const file = entry.certFile && fs.existsSync(entry.certFile) ? keepCertificate(this.paths, entry.certFile) : null;
      const cred = await racCredentials(this.paths.credentials, file);
      const { status, body } = await racRequest({ host, path: '/devices', token: entry.token, cred });
      if (status >= 400 || !body?.Devices) {
        throw Object.assign(new Error(`The air conditioner answered HTTP ${status} to the earlier plugin's token.`), { code: status === 401 || status === 403 ? 'token_rejected' : 'connection' });
      }
      const mac = arpMac(host);
      const identity = identityOf(body, { host, mac });
      saveToken(this.paths, identity.di, { host, token: entry.token, ...(file ? { certFile: file } : {}) });
      const resources = toResources(body);
      this.lastProbes.set(host, { identity, resources });
      return { ...this.present({ host, mac, identity, resources, online: true, updatedAt: Date.now(), protocol: RAC }, 'probe'), suggestedName: entry.name };
    } catch (err) {
      return this.fail(err);
    }
  }

  /**
   * "Find out from my air conditioner" (experimental): with the unit on, each mode and fan speed is
   * set for a moment and read back, then its own are put back. Nothing is saved here: the page shows
   * the finding in the two answers, and the owner keeps it with Add or Update.
   */
  async racDetect({ host } = {}) {
    const auth = tokenFor(this.paths, { host });
    if (!auth?.token) {
      throw new RequestError('Pair this air conditioner first.', { code: 'legacy_http' });
    }
    try {
      return await racDetect({ host, token: auth.token, cred: await racCredentials(this.paths.credentials, auth.certFile ?? null) });
    } catch (err) {
      return this.fail(err);
    }
  }

  async racPair({ host, certFile = null } = {}) {
    if (typeof host !== 'string' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(host.trim())) {
      throw new RequestError('Enter a valid IP address.', { code: 'bad_host' });
    }
    host = host.trim();
    const file = typeof certFile === 'string' && certFile.trim() ? certFile.trim() : null;
    if (file && !fs.existsSync(file)) {
      throw new RequestError('The certificate file was not found at that path.', { code: 'cert_file' });
    }
    try {
      // A certificate of the owner's own is kept as a copy in this plugin's folder, so it stays when the original goes.
      const kept = file ? keepCertificate(this.paths, file) : null;
      const cred = await racCredentials(this.paths.credentials, kept);
      const token = await requestToken({ host, cred, timeoutMs: 60_000 });
      const { status, body } = await racRequest({ host, path: '/devices', token, cred });
      if (status >= 400 || !body?.Devices) {
        throw Object.assign(new Error(`The air conditioner gave a token but answered HTTP ${status} to the first reading.`), { code: 'connection' });
      }
      const mac = arpMac(host);
      const identity = identityOf(body, { host, mac });
      saveToken(this.paths, identity.di, { host, token, ...(kept ? { certFile: kept } : {}) });
      const resources = toResources(body);
      this.lastProbes.set(host, { identity, resources });
      return this.present({ host, mac, identity, resources, online: true, updatedAt: Date.now(), protocol: RAC }, 'probe');
    } catch (err) {
      return this.fail(err);
    }
  }

  /** A soundbar found on the TV info page (2.0.32, issue #11): added over its IP control, with no TV pairing. */
  presentSoundbar(host, tv) {
    const deviceId = tv.id ? `sb-${tv.id}` : tv.mac ? `sb-${tv.mac.replace(/:/g, '')}` : null;
    const tokens = readJson(this.paths.soundbarTokens) ?? {};
    return {
      host, deviceId, mac: tv.mac, source: 'probe',
      described: { kind: 'soundbar', deviceId, model: tv.model, support: 'experimental', reason: null, features: [], unknownResources: [] },
      soundbar: { name: tv.name, paired: Boolean(deviceId && tokens[deviceId]) },
    };
  }

  /**
   * Whether the soundbar's IP control answers: it hands out a token, which is kept for the bridge.
   * Nothing is pressed on the soundbar. A soundbar takes one token at a time, so a check while the
   * bridge runs it makes the bridge ask for its own again, once.
   */
  async soundbarCheck({ host } = {}) {
    if (typeof host !== 'string' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(host.trim())) {
      throw new RequestError('Enter a valid IP address.', { code: 'bad_host' });
    }
    host = host.trim();
    const tv = await tvInfo(host, { soundbarPort: this.soundbarPort });
    const { deviceId } = tv ? this.presentSoundbar(host, tv) : {};
    if (!deviceId) {
      throw new RequestError('The soundbar does not answer. Switch it on and try again.', { code: 'soundbar_off' });
    }
    const client = new SoundbarClient({ host, timeoutMs: 5000,
      saveToken: (token) => writeJson(this.paths.soundbarTokens, { ...(readJson(this.paths.soundbarTokens) ?? {}), [deviceId]: token }) });
    try {
      await client.pair();
      return { deviceId, power: await client.power() };
    } catch (err) {
      throw new RequestError(err.code === 'unreachable'
        ? 'Its IP control does not answer. In the SmartThings app, open the soundbar, switch IP control on, then check again.'
        : `The soundbar refused: ${err.message}`, { code: 'soundbar_ip_control' });
    }
  }

  presentTv(host, tv) {
    if (tv.soundbar) {
      return this.presentSoundbar(host, tv);
    }
    const deviceId = tv.id ? `tv-${tv.id}` : tv.mac ? `tv-${tv.mac.replace(/:/g, '')}` : null;
    const tokens = readJson(this.paths.tvTokens) ?? {};
    return {
      host, deviceId, mac: tv.mac, source: 'probe',
      // A 2014 or 2015 model is found by a scan but speaks an older channel. Without the library
      // its encryption needs it is not supported, and said so at once; with it, it is a trial.
      described: { kind: 'tv', deviceId, model: tv.model, support: tv.oldRemote && !this.oldLibrary() ? 'unsupported' : 'experimental',
        reason: !tv.oldRemote ? null : this.oldLibrary() ? 'tv-old-trial' : 'tv-old-model', features: [], unknownResources: [] },
      // Models without token support connect after one approval and hand out no token.
      tv: { name: tv.name, power: tv.power, tokenAuth: tv.tokenAuth, paired: Boolean(deviceId && tokens[deviceId]),
        pointer: tv.oldRemote ? false : typeof tv.pointer === 'boolean' ? tv.pointer : null,
        ...(tv.oldRemote ? { old: true, oldCommand: oldInstallCommand(this.homebridgeStoragePath) } : {}) },
    };
  }

  /** Ask the TV for permission; the owner answers "Allow" on its screen. */
  /**
   * Trial: send a text to the field a TV's on-screen keyboard is open on, over
   * the pairing the TV already granted. Nothing is stored and the text is not logged.
   */
  async tvText({ host, id, text, done } = {}) {
    if (typeof host !== 'string' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(host.trim())) {
      throw new RequestError('Enter a valid IP address.', { code: 'bad_host' });
    }
    if (typeof text !== 'string' || !text.length || text.length > 200) {
      throw new RequestError('Enter a text of up to 200 characters.', { code: 'bad_text' });
    }
    const token = (readJson(this.paths.tvTokens) ?? {})[id] ?? null;
    let keyboard = null;
    if (isOldIdentity(token)) {
      throw new RequestError('This TV takes no typed text over its remote channel.', { code: 'tv_old_no_text' });
    }
    const remote = new TizenRemote({ host: host.trim(), token, onKeyboard: (open) => { keyboard = open; } });
    try {
      await remote.open();
      // A moment for the TV to say whether its keyboard is open, then the text.
      await new Promise((resolve) => setTimeout(resolve, 700));
      const before = keyboard;
      await remote.text(text, { done: Boolean(done) });
      await new Promise((resolve) => setTimeout(resolve, 700));
      return { sent: true, keyboardBefore: before, keyboardAfter: keyboard };
    } catch (err) {
      throw new RequestError(err.message, { code: err.code ?? 'tv_error' });
    } finally {
      remote.close();
    }
  }

  async tvPair({ host } = {}) {
    if (typeof host !== 'string' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(host.trim())) {
      throw new RequestError('Enter a valid IP address.', { code: 'bad_host' });
    }
    host = host.trim();
    const tv = await tvInfo(host, { soundbarPort: this.soundbarPort });
    if (!tv) {
      throw new RequestError('The TV does not answer. Switch it on and try again.', { code: 'tv_off' });
    }
    if (tv.soundbar) {
      throw new RequestError('This is a soundbar: it is added over its IP control, with no pairing on a screen.', { code: 'soundbar_not_tv' });
    }
    const { deviceId } = this.presentTv(host, tv);
    if (tv.oldRemote) {
      // Trial: these models pair with a PIN on their screen, and only where the library is installed.
      if (!this.oldLibrary()) {
        throw new RequestError('This TV is a 2014 or 2015 model. It takes a remote only over an older channel that this plugin does not support by itself, so no question appears on its screen.', { code: 'tv_old_model' });
      }
      if (!deviceId) {
        throw new RequestError('The TV did not report an identity.', { code: 'no_identity' });
      }
      try {
        await oldRequestPin(host);
      } catch (err) {
        throw new RequestError(err.message, { code: err.code ?? 'tv_error' });
      }
      return { pin: true, deviceId };
    }
    if (!deviceId) {
      throw new RequestError('The TV did not report an identity.', { code: 'no_identity' });
    }
    const tokens = readJson(this.paths.tvTokens) ?? {};
    let token = tokens[deviceId] ?? null;
    const remote = new TizenRemote({ host, token, onToken: (t) => { token = t; } });
    try {
      await remote.open(60_000);
    } catch (err) {
      throw new RequestError(err.message, { code: err.code ?? 'tv_error' });
    } finally {
      remote.close();
    }
    if (token) {
      ensureDir(this.paths.root);
      writeJson(this.paths.tvTokens, { ...(readJson(this.paths.tvTokens) ?? {}), [deviceId]: token });
    }
    // The TV said yes: remembered as its permission for this plugin, shown beside the TV's name.
    const facts = readJson(this.paths.tvFacts) ?? {};
    writeJson(this.paths.tvFacts, { ...facts, [deviceId]: { ...facts[deviceId], allowed: true } });
    return { paired: true, deviceId };
  }

  /** The encryption library the 2014 and 2015 TVs need, where the owner installed it; else null. */
  oldLibrary() {
    return oldEncryption([this.homebridgeStoragePath]);
  }

  /** Trial: finish pairing a 2014 or 2015 TV with the PIN on its screen. The PIN is not kept or logged. */
  async tvPin({ host, pin } = {}) {
    if (typeof host !== 'string' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(host.trim())) {
      throw new RequestError('Enter a valid IP address.', { code: 'bad_host' });
    }
    if (typeof pin !== 'string' || !/^\d{4,8}$/.test(pin.trim())) {
      throw new RequestError('Enter the PIN shown on the TV.', { code: 'tv_pin_wrong' });
    }
    host = host.trim();
    const encryption = this.oldLibrary();
    if (!encryption) {
      throw new RequestError('The library this TV needs is not installed.', { code: 'tv_old_model' });
    }
    const tv = await tvInfo(host, { soundbarPort: this.soundbarPort });
    const deviceId = tv ? this.presentTv(host, tv).deviceId : null;
    if (!deviceId) {
      throw new RequestError('No Samsung TV answered at this address. Is it switched on?', { code: 'tv_off' });
    }
    let identity;
    try {
      identity = await oldConfirmPin(host, pin.trim(), encryption);
    } catch (err) {
      throw new RequestError(err.message, { code: err.code ?? 'tv_error' });
    }
    ensureDir(this.paths.root);
    writeJson(this.paths.tvTokens, { ...(readJson(this.paths.tvTokens) ?? {}), [deviceId]: identity });
    const facts = readJson(this.paths.tvFacts) ?? {};
    writeJson(this.paths.tvFacts, { ...facts, [deviceId]: { ...facts[deviceId], allowed: true } });
    return { paired: true, deviceId };
  }

  /** Resolve a MAC address to its current IP address on the local network. */
  async locate(mac) {
    let helper;
    try {
      const spawn = await helperSpawn(this.paths, await this.pluginConfig());
      helper = new HelperClient({ command: spawn.command, args: spawn.args, env: spawn.env, restartDelaysMs: [] });
      helper.stopped = true;
      await helper.start();
      const hints = listSnapshots(this.paths).map((s) => s.host).filter(Boolean).slice(0, 3);
      const found = await helper.request('locate', { mac, hints }, 60_000);
      return found.host;
    } catch (err) {
      return this.fail(err);
    } finally {
      await helper?.stop();
    }
  }

  async diagnostics({ deviceId, host } = {}) {
    // A TV keeps no readings: its own info page is asked now, with what the plugin learned about it.
    const tv = this.configDevices().find((d) => d.type === 'tv' && ((deviceId && d.id === deviceId) || (!deviceId && host && d.host === host)));
    if (tv || String(deviceId ?? '').startsWith('tv-')) {
      const page = await tvInfoPage(tv?.host ?? host, { timeoutMs: 3000 });
      if (!page) {
        throw new RequestError('The TV does not answer. Switch it on and try again.', { code: 'tv_off' });
      }
      const facts = (readJson(this.paths.tvFacts) ?? {})[tv?.id ?? deviceId] ?? {};
      return {
        kind: 'tv',
        model: page.device?.modelName ?? page.device?.model ?? null,
        modelYear: modelYear(page),
        pointer: pointerSupport(page),
        learned: { pointer: facts.pointer ?? null, reportsPower: facts.reportsPower ?? null, screenPortSeen: facts.screenPortSeen ?? null },
        options: tv ? { tile: tv.tvMode !== 'switches', appleRemote: tv.appleRemote === true, touch: tv.appleRemoteTouch ?? 'arrows', switches: tv.tvSwitches ?? [] } : null,
        info: tvInfoForDiagnostics(page),
      };
    }
    const snap = (deviceId && listSnapshots(this.paths).find((s) => s.deviceId === deviceId))
      || (host && this.lastProbes.get(host))
      || (host && listSnapshots(this.paths).find((s) => s.host === host));
    if (!snap?.resources) {
      throw new RequestError('No stored reading for this appliance yet.', { code: 'no_snapshot' });
    }
    return diagnosticsDump(snap.identity, snap.resources);
  }

  /**
   * This plugin's saved appliance list, straight from the Homebridge config
   * file. Read-only, and only this plugin's own platform block is returned.
   */
  /** Free the space of a Python runtime that is no longer in use. */
  async removeRuntime() {
    if (chosenEngine(await this.pluginConfig()) !== 'javascript') {
      throw new RequestError('The Python runtime is in use. Switch to the JavaScript engine first.', { code: 'runtime_in_use' });
    }
    const { freed } = removePythonRuntime(this.paths);
    this.forgetRuntime();
    return { freedMb: Math.round(freed / 1e6) };
  }

  /** Whether bridge.bind is set in the Homebridge configuration. */
  bindSet() {
    try {
      const bind = JSON.parse(fs.readFileSync(this.homebridgeConfigPath, 'utf8'))?.bridge?.bind;
      return Array.isArray(bind) ? bind.some((b) => typeof b === 'string' && b.trim()) : typeof bind === 'string' && Boolean(bind.trim());
    } catch {
      return null;
    }
  }

  /** This plugin's own block of the Homebridge configuration. */
  async pluginConfig() {
    try {
      const all = JSON.parse(fs.readFileSync(this.homebridgeConfigPath, 'utf8'));
      const block = (all.platforms || []).find((p) => p?.platform === 'SamsungLocal') ?? {};
      return { engine: block.engine, pythonPath: block.pythonPath };
    } catch {
      return {};
    }
  }

  /** This plugin's appliance list as saved in the Homebridge config file (read-only). */
  configDevices() {
    try {
      const all = JSON.parse(fs.readFileSync(this.homebridgeConfigPath, 'utf8'));
      const block = (all.platforms || []).find((p) => p?.platform === 'SamsungLocal');
      return Array.isArray(block?.devices) ? block.devices : [];
    } catch {
      return [];
    }
  }

  savedDevices() {
    try {
      const all = JSON.parse(fs.readFileSync(this.homebridgeConfigPath, 'utf8'));
      const block = (all.platforms || []).find((p) => p?.platform === 'SamsungLocal');
      if (!block) { return {}; }
      return {
        devices: Array.isArray(block.devices) ? block.devices : [],
        pollInterval: block.pollInterval,
        pushUpdates: block.pushUpdates,
        engine: block.engine,
        followAddress: block.followAddress,
        acStyle: block.acStyle,
        via: block.via,
      };
    } catch {
      return {};
    }
  }

  /**
   * Names of appliances the existing SmartThings plugin knows, for naming
   * only. Strictly read-only: opens Homebridge's accessory cache for reading
   * and never writes to it or to the other plugin's files.
   */
  /** Names to suggest when an appliance is added: the ones remembered here, and the previous plugin's by ID. */
  names() {
    const legacy = this.legacyDevices();
    return { remembered: readJson(this.paths.names) ?? {}, legacyById: legacy.byId ?? {} };
  }

  legacyDevices() {
    const dir = path.join(this.homebridgeStoragePath, 'accessories');
    const names = new Set();
    const byId = {}; // the previous plugin's name of an appliance, under the ID it kept for it (read only)
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((n) => n.startsWith('cachedAccessories'));
    } catch {
      return { names: [], byId };
    }
    for (const file of files) {
      try {
        const list = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        for (const acc of Array.isArray(list) ? list : []) {
          if (acc?.plugin === OLD_PLUGIN && typeof acc.displayName === 'string') {
            names.add(acc.displayName);
            const ctx = acc.context ?? {};
            for (const id of [ctx.device?.deviceId, ctx.deviceId, ctx.device?.id, ctx.id]) {
              if (typeof id === 'string' && id) { byId[id.toLowerCase()] = acc.displayName; }
            }
          }
        }
      } catch { /* unreadable cache file: skip */ }
    }
    return { names: [...names].sort(), byId };
  }

  wipe({ confirm, keepRuntime } = {}) {
    if (confirm !== 'DELETE') {
      throw new RequestError('Confirmation text does not match.', { code: 'not_confirmed' });
    }
    // While the bridge runs it writes readings and its certificate back: the folder would come back half full.
    if (bridgeRunning(this.paths)) {
      throw new RequestError('This plugin\'s child bridge is running. Switch it off first, then delete.', { code: 'bridge_running' });
    }
    return { removed: wipePluginData(this.homebridgeStoragePath, { keepRuntime: Boolean(keepRuntime) }) };
  }
}

(() => new UiServer())();
