/**
 * Experimental: Samsung air conditioners that only offer the older interface on TCP 8888
 * (HTTPS with a token, roughly the 2016 to 2018 units).
 *
 * Written for this plugin from the protocol facts several independent projects describe the
 * same way (the paths /devices, /devices/0/mode, /devices/0/temperatures/0, /devices/0/wind,
 * the token asked at /devicetoken/request and sent back to port 8889 once the unit is switched
 * on). No code of those projects is used: none of them carries a licence. The Samsung client
 * certificate they ship is not shipped here either: the plugin makes its own, and the owner may
 * point to a certificate file of their own when a unit refuses it.
 *
 * It runs inside the plugin's own process (plain HTTPS needs no engine), so it works the same
 * with the Python and the JavaScript engine, and it never touches the connection of any other
 * appliance. The unit's answer is turned into the same resources a newer unit reports, so the
 * air-conditioner accessory, its tiles and its rules are the ones already in use.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { createHash, webcrypto } from 'node:crypto';
import * as x509 from '@peculiar/x509';
import { readJson, writeJson, ensureDir } from '../storage.js';

x509.cryptoProvider.set(webcrypto);

export const RAC_PORT = 8888;
export const TOKEN_PORT = 8889;
export const PROTOCOL = 'rac8888';
const V = 'x.com.samsung.da.';
/**
 * What the unit can do, when it does not say so itself (1.9.16): the owner answers two questions
 * from the remote in the settings — cooling only or cooling and heating, and how many fan speeds —
 * or lets the plugin find out (racDetect). Cooling only and three speeds are the default: heating is
 * the less common case here, and a Heat mode the unit refuses would only fail when chosen.
 */
const ALL_MODES = ['Cool', 'Heat', 'Dry', 'Wind', 'Auto'];
const FAN_CHOICES = { 2: ['0', '1', '3'], 3: ['0', '1', '2', '3'], 4: ['0', '1', '2', '3', '4'] };

/** What the unit itself says it supports: its mode list and its top fan speed, each null when it is silent. */
export function capsOf(json) {
  const d = json?.Devices?.[0] ?? {};
  const modes = list(d.Mode?.supportedModes).map(String).filter(Boolean);
  const max = Number(d.Wind?.maxSpeedLevel);
  return { modes: modes.length ? modes : null, fans: Number.isInteger(max) && max >= 1 ? Math.min(max, 4) : null };
}

/** The owner's answers (or a finding), made safe: { heat: boolean, fans: 2 | 3 | 4 }. */
export function capsChoice(c) {
  const fans = [2, 3, 4].includes(Number(c?.fans)) ? Number(c.fans) : 3;
  return { heat: c?.heat === true, fans };
}

/** The modes and fan speeds to offer: the unit's own when it says them, else the owner's answers. */
export function offerOf(json, chosen = null) {
  const own = capsOf(json);
  const c = capsChoice(chosen);
  const modes = own.modes ?? ALL_MODES.filter((m) => m !== 'Heat' || c.heat);
  const fans = own.fans ? FAN_CHOICES[Math.max(2, own.fans)] ?? FAN_CHOICES[4] : FAN_CHOICES[c.fans];
  return { modes, fans, reported: { modes: own.modes !== null, fans: own.fans !== null } };
}
/** These units speak an old TLS version with old ciphers; allowed for them only. */
const TLS = { minVersion: 'TLSv1', ciphers: 'DEFAULT:@SECLEVEL=0', rejectUnauthorized: false };

// ------------------------------------------------------------------ translation

/** The unit's /devices answer, as the resources of a newer air conditioner. */
export function toResources(json, caps = null) {
  const d = json?.Devices?.[0] ?? {};
  const offer = offerOf(json, caps);
  const t = d.Temperatures?.[0] ?? {};
  const w = d.Wind ?? {};
  const out = {
    '/power/vs/0': { [`${V}power`]: d.Operation?.power ?? null },
    '/mode/vs/0': {
      [`${V}modes`]: list(d.Mode?.modes),
      [`${V}supportedModes`]: offer.modes,
    },
    '/temperatures/vs/0': {
      [`${V}items`]: [{
        [`${V}id`]: '0',
        [`${V}current`]: t.current ?? null,
        [`${V}desired`]: t.desired ?? null,
        [`${V}unit`]: t.unit ?? 'Celsius',
        [`${V}minimum`]: t.minimum ?? 16,
        [`${V}maximum`]: t.maximum ?? 30,
      }],
    },
    '/wind/strength/vs/0': {
      [`${V}modes`]: [String(w.speedLevel ?? 0)],
      [`${V}supportedModes`]: offer.fans,
    },
    // The first version works the basics only: power, mode, temperature and fan speed. What else
    // the unit reports (comfort modes, display light, swing) is kept here, so the settings list it
    // under "reported but not used yet" and it can be added once the basics are confirmed.
    '/legacy/reported/0': { options: list(d.Mode?.options), direction: w.direction ?? null,
      // What the settings show under "What your air conditioner supports": from the unit, or from the owner.
      caps: { modes: offer.modes, fans: offer.fans.length - 1, reported: offer.reported, chosen: capsChoice(caps) } },
  };
  const name = d.Name ?? d.ModelInformation?.modelNumber ?? null;
  if (name) {
    out['/information/vs/0'] = { [`${V}description`]: String(name) };
  }
  return out;
}

/** One write of the air-conditioner rules, as the unit's own request; null when it has none. */
export function toRequest(writePath, body = {}) {
  const p = (writePath ?? []).join('/');
  if (p === 'power/vs/0' && body[`${V}power`]) {
    return { method: 'PUT', path: '/devices/0', json: { Operation: { power: body[`${V}power`] } } };
  }
  if (p === 'mode/vs/0' && Array.isArray(body[`${V}modes`])) {
    return { method: 'PUT', path: '/devices/0/mode', json: { modes: body[`${V}modes`] } };
  }
  if (p === 'temperatures/vs/0') {
    const desired = Number(body[`${V}items`]?.[0]?.[`${V}desired`]);
    return Number.isFinite(desired) ? { method: 'PUT', path: '/devices/0/temperatures/0', json: { desired } } : null;
  }
  if (p === 'wind/strength/vs/0' && `${V}modes` in body) {
    const speedLevel = Number([].concat(body[`${V}modes`])[0]);
    return Number.isFinite(speedLevel) ? { method: 'PUT', path: '/devices/0/wind', json: { speedLevel } } : null;
  }
  return null; // anything else (comfort modes, light, swing) is not sent in this first version
}

/** A stable identity: by MAC address when the network knows it, else by address. */
export function identityOf(json, { host, mac } = {}) {
  const tail = mac ? mac.replace(/[^0-9a-fA-F]/g, '').toLowerCase() : String(host ?? '').replace(/[^0-9a-zA-Z]/g, '-');
  const d = json?.Devices?.[0] ?? {};
  return {
    di: `rac-${tail}`,
    types: ['oic.d.airconditioner'],
    platformModel: d.ModelInformation?.modelNumber ?? d.Name ?? 'Samsung air conditioner (TCP 8888)',
    protocol: PROTOCOL,
  };
}

function list(v) {
  return Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
}

/** The MAC address the system last saw at this address (Linux), or null. */
export function arpMac(host, file = '/proc/net/arp') {
  try {
    const line = fs.readFileSync(file, 'utf8').split('\n').find((l) => l.split(/\s+/)[0] === host);
    const mac = line?.split(/\s+/)[3];
    return mac && mac !== '00:00:00:00:00:00' ? mac.toLowerCase() : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ credentials and tokens

/**
 * The client certificate: the owner's own file when one is set, else one the plugin makes once.
 * A file holds the certificate and its private key, both in PEM.
 */
export async function racCredentials(dir, certFile = null) {
  if (certFile) {
    const pem = fs.readFileSync(certFile, 'utf8');
    return { cert: pem, key: pem, own: true };
  }
  const file = path.join(dir, 'rac-client.pem');
  if (fs.existsSync(file)) {
    const pem = fs.readFileSync(file, 'utf8');
    return { cert: pem, key: pem, own: false };
  }
  // RSA, which these old TLS versions all take.
  const alg = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
  const keys = await webcrypto.subtle.generateKey(alg, true, ['sign', 'verify']);
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: '01',
    name: 'CN=homebridge-samsung-local',
    notBefore: new Date(Date.now() - 24 * 3600 * 1000),
    notAfter: new Date(Date.now() + 20 * 365 * 24 * 3600 * 1000),
    signingAlgorithm: alg,
    keys,
  });
  const pkcs8 = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey)).toString('base64');
  const keyPem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;
  const pem = `${cert.toString('pem')}\n${keyPem}`;
  ensureDir(dir);
  fs.writeFileSync(file, pem, { mode: 0o600 });
  return { cert: pem, key: pem, own: false };
}

/** Tokens live beside the other credentials, never in the settings or the log. */
export function readTokens(paths) {
  return readJson(paths.racTokens, {}) ?? {};
}

export function saveToken(paths, deviceId, value) {
  const all = readTokens(paths);
  all[deviceId] = { ...all[deviceId], ...value, savedAt: Date.now() };
  writeJson(paths.racTokens, all);
  try { fs.chmodSync(paths.racTokens, 0o600); } catch { /* best effort */ }
}

export function tokenFor(paths, { id = null, host = null } = {}) {
  const all = readTokens(paths);
  if (id && all[id]) {
    return { deviceId: id, ...all[id] };
  }
  const found = Object.entries(all).find(([, v]) => v.host === host);
  return found ? { deviceId: found[0], ...found[1] } : null;
}

/**
 * Air conditioners an earlier plugin for TCP 8888 already works, as its entries in the Homebridge
 * settings say. Read only: nothing of that plugin or of its settings is ever changed.
 */
export function olderPluginEntries(configFile, { ownPlatform = null } = {}) {
  const config = readJson(configFile, null);
  const all = [...(config?.accessories ?? []), ...(config?.platforms ?? []).flatMap((p) => (p?.platform === ownPlatform ? [] : [p, ...(Array.isArray(p?.devices) ? p.devices : [])]))];
  const out = [];
  for (const e of all) {
    const host = [e?.ip, e?.host, e?.ip_address].find((v) => typeof v === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(v.trim()))?.trim();
    const token = typeof e?.token === 'string' && e.token.trim().length >= 6 ? e.token.trim() : null;
    const certFile = [e?.patchCert, e?.cert, e?.certFile].find((v) => typeof v === 'string' && v.trim())?.trim() ?? null;
    // Only what is plainly such an air conditioner: an address, a token, and its certificate or a Samsung name.
    if (host && token && (certFile || /samsung/i.test(`${e.accessory ?? ''} ${e.platform ?? ''}`)) && !out.some((x) => x.host === host)) {
      out.push({ host, token, certFile, name: typeof e.name === 'string' ? e.name : null });
    }
  }
  return out;
}

/**
 * A copy of the owner's certificate file in this plugin's own folder, so removing the earlier
 * plugin later does not stop the air conditioner here. The file never leaves this computer.
 */
export function keepCertificate(paths, file) {
  const pem = fs.readFileSync(file, 'utf8');
  if (!/BEGIN CERTIFICATE/.test(pem) || !/PRIVATE KEY/.test(pem)) {
    throw fail('cert_file', 'That file does not hold a certificate and its key in PEM.');
  }
  const copy = path.join(paths.credentials, `rac-own-${createHash('sha256').update(pem).digest('hex').slice(0, 12)}.pem`);
  if (!fs.existsSync(copy)) {
    ensureDir(paths.credentials);
    fs.writeFileSync(copy, pem, { mode: 0o600 });
  }
  return copy;
}

// ------------------------------------------------------------------ HTTPS

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

/** One request to the unit. Resolves { status, body }; rejects with a code on no answer. */
export function racRequest({ host, port = RAC_PORT, method = 'GET', path: p, json = null, token = null, headers = {}, cred, timeoutMs = 8000 }) {
  return new Promise((resolve, reject) => {
    const data = json === null ? null : Buffer.from(JSON.stringify(json));
    const req = https.request({
      host, port, method, path: p, ...TLS, cert: cred?.cert, key: cred?.key, agent: false, timeout: timeoutMs,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(data ? { 'Content-Length': data.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch { body = null; }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('timeout', () => req.destroy(fail('timeout', 'The air conditioner did not answer in time.')));
    req.on('error', (err) => {
      if (err.code === 'timeout') {
        reject(err);
      } else if (/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/.test(err.code ?? '')) {
        reject(fail('connection', `No answer on TCP ${port}: ${err.code}.`));
      } else if (/alert|handshake|certificate|SSL|TLS/i.test(err.message)) {
        reject(fail('cert_refused', `The air conditioner refused the secure connection (${err.message}). A certificate file of your own may be needed.`));
      } else {
        reject(fail('connection', err.message));
      }
    });
    if (data) {
      req.write(data);
    }
    req.end();
  });
}

/**
 * Ask the unit for its token. The unit answers once it is switched on with its remote: it sends
 * the token back to this computer on TCP 8889 (and some send it in the answer itself).
 */
export function requestToken({ host, port = RAC_PORT, cred, timeoutMs = 60_000, listenPort = TOKEN_PORT, onListening } = {}) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err, token) => {
      if (done) { return; }
      done = true;
      clearTimeout(timer);
      server.close();
      err ? reject(err) : resolve(token);
    };
    const server = https.createServer({ ...TLS, cert: cred.cert, key: cred.key }, (req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        try {
          const token = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.DeviceToken;
          if (token) { finish(null, String(token)); }
        } catch { /* not the token */ }
      });
    });
    server.on('error', (err) => finish(fail('token_port', `TCP ${listenPort} could not be opened here (${err.code ?? err.message}). Homebridge needs host networking.`)));
    const timer = setTimeout(() => finish(fail('token_timeout', 'No token came: the air conditioner was not switched on with its remote in time.')), timeoutMs);
    server.listen(listenPort, () => {
      onListening?.();
      racRequest({ host, port, method: 'POST', path: '/devicetoken/request', cred, headers: { DeviceToken: 'xxxxxxxxxxx' }, timeoutMs })
        .then(({ status, body }) => {
          if (body?.DeviceToken) {
            finish(null, String(body.DeviceToken));
          } else if (status >= 400) {
            finish(fail('token_refused', `The air conditioner refused to hand out a token (HTTP ${status}).`));
          }
        })
        .catch((err) => { if (err.code !== 'timeout') { finish(err); } });
    });
  });
}

// ------------------------------------------------------------------ the link's other end

const STALL_AFTER = 1; // "No Response" at the first silent reading, as for the other appliances
const OFFLINE_AFTER = 3;

/**
 * Find out what the unit takes (1.9.16, experimental), for the settings' "Find out from my air
 * conditioner": with the unit on, each mode and then each fan speed is set for a moment and read
 * back; what the unit kept is what it supports. Its own mode and speed are put back at the end, also
 * after a failure. It beeps once for each step, about half a minute in all.
 */
export async function racDetect({ host, port = RAC_PORT, token, cred, settleMs = 1500, timeoutMs = 8000 } = {}) {
  const ask = (o) => racRequest({ host, port, token, cred, timeoutMs, ...o });
  const read = async () => {
    const { status, body } = await ask({ path: '/devices' });
    if (status === 401 || status === 403) { throw fail('token_rejected', 'The air conditioner no longer accepts its token: pair it again in the plugin settings.'); }
    if (!body?.Devices) { throw fail('connection', `HTTP ${status} without the state`); }
    return body.Devices[0] ?? {};
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const before = await read();
  if (String(before.Operation?.power ?? '').toLowerCase() !== 'on') {
    throw fail('ac_off', 'Switch the air conditioner on first: what it supports is found while it runs.');
  }
  const mode0 = list(before.Mode?.modes)[0] ?? null;
  const fan0 = Number(before.Wind?.speedLevel);
  const modes = [];
  const taken = [];
  try {
    for (const m of ALL_MODES) {
      const { status } = await ask({ method: 'PUT', path: '/devices/0/mode', json: { modes: [m] } });
      await wait(settleMs);
      if (status < 300 && list((await read()).Mode?.modes)[0] === m) { modes.push(m); }
    }
    // Speeds are tried in a mode that has them: cooling, or the unit's own when cooling was refused.
    const base = modes.includes('Cool') ? 'Cool' : mode0;
    if (base) { await ask({ method: 'PUT', path: '/devices/0/mode', json: { modes: [base] } }); await wait(settleMs); }
    for (const level of [1, 2, 3, 4]) {
      const { status } = await ask({ method: 'PUT', path: '/devices/0/wind', json: { speedLevel: level } });
      await wait(settleMs);
      // Every speed is tried, not only up to the first one refused: a unit with two speeds takes 1 and 3.
      if (status < 300 && Number((await read()).Wind?.speedLevel) === level) { taken.push(level); }
    }
  } finally {
    // Back as it was, whatever happened above.
    if (mode0) { await ask({ method: 'PUT', path: '/devices/0/mode', json: { modes: [mode0] } }).catch(() => {}); }
    if (Number.isFinite(fan0)) { await ask({ method: 'PUT', path: '/devices/0/wind', json: { speedLevel: fan0 } }).catch(() => {}); }
  }
  // Only a pattern the settings can offer counts; anything else leaves the owner's answer in place.
  const key = taken.join('');
  const fans = { 1234: 4, 123: 3, 13: 2 }[key] ?? null;
  return { modes, heat: modes.includes('Heat'), fans };
}

/**
 * Speaks the helper's language (probe, open, close, write, refresh; state and status events) for
 * the units on TCP 8888, so the same DeviceLink and accessory carry them.
 */
export class RacHelper extends EventEmitter {
  constructor({ paths, log = console, timeoutMs = 8000, readAfterWriteMs = 2000 } = {}) {
    super();
    this.paths = paths;
    this.log = log;
    this.timeoutMs = timeoutMs;
    this.readAfterWriteMs = readAfterWriteMs;
    this.running = true;
    this.workers = new Map();
  }

  async #cred(auth) {
    return racCredentials(this.paths.credentials, auth?.certFile ?? null);
  }

  async request(op, params = {}) {
    switch (op) {
      case 'probe': return this.#probe(params);
      case 'open': return this.#open(params);
      case 'close': return this.#close(params.key);
      case 'refresh': {
        const w = this.workers.get(params.key);
        if (w) { w.soon(Number(params.delay) * 1000 || 0); }
        return { scheduled: Boolean(w) };
      }
      case 'write': return this.#write(params);
      default: throw fail('bad_request', `unknown op ${op}`);
    }
  }

  async #probe({ host, port = null, id = null, caps = null }) {
    const auth = tokenFor(this.paths, { id, host });
    if (!auth?.token) {
      throw fail('legacy_http', 'This air conditioner uses the older TCP 8888 interface and is not paired yet: pair it in the plugin settings.');
    }
    const cred = await this.#cred(auth);
    const { status, body } = await racRequest({ host, port: port ?? RAC_PORT, path: '/devices', token: auth.token, cred, timeoutMs: this.timeoutMs });
    if (status === 401 || status === 403) {
      throw fail('token_rejected', 'The air conditioner no longer accepts its token: pair it again in the plugin settings.');
    }
    if (status >= 400 || !body?.Devices) {
      throw fail('connection', `The air conditioner answered HTTP ${status} without its state.`);
    }
    const mac = arpMac(host);
    const identity = { ...identityOf(body, { host, mac }), di: auth.deviceId };
    return { host, port: port ?? RAC_PORT, mac, identity, resources: toResources(body, caps), protocol: PROTOCOL };
  }

  async #open({ key, host, port = null, pollInterval = 5, caps = null }) {
    await this.#close(key);
    const worker = new RacWorker(this, { key, host, port: port ?? RAC_PORT, pollMs: Math.max(1, Number(pollInterval) || 5) * 1000, caps });
    this.workers.set(key, worker);
    worker.start();
    return { opened: key };
  }

  async #close(key) {
    const w = this.workers.get(key);
    if (w) {
      w.stop();
      this.workers.delete(key);
    }
    return { closed: Boolean(w) };
  }

  async #write({ key, path: writePath, body }) {
    const w = this.workers.get(key);
    if (!w) {
      throw fail('unknown_device', 'No such device is open.');
    }
    const r = toRequest(writePath, body);
    if (!r) {
      return { accepted: false, code: 'unsupported', detail: 'not available over the older interface' };
    }
    const auth = tokenFor(this.paths, { id: key, host: w.host });
    const { status } = await racRequest({ host: w.host, port: w.port, ...r, token: auth?.token, cred: await this.#cred(auth), timeoutMs: this.timeoutMs });
    w.soon(this.readAfterWriteMs);
    return status < 300 ? { accepted: true, code: String(status) } : { accepted: false, code: String(status) };
  }

  async stop() {
    this.running = false;
    for (const key of [...this.workers.keys()]) {
      await this.#close(key);
    }
  }

  /** Used by the workers. */
  async read(worker) {
    const auth = tokenFor(this.paths, { id: worker.key, host: worker.host });
    const started = Date.now();
    const { status, body } = await racRequest({ host: worker.host, port: worker.port, path: '/devices', token: auth?.token, cred: await this.#cred(auth), timeoutMs: this.timeoutMs });
    if (status === 401 || status === 403) {
      throw fail('token_rejected', 'The air conditioner no longer accepts its token: pair it again in the plugin settings.');
    }
    if (!body?.Devices) {
      throw fail('connection', `HTTP ${status} without the state`);
    }
    return { resources: toResources(body, worker.caps), readMs: Date.now() - started };
  }
}

class RacWorker {
  constructor(owner, { key, host, port, pollMs, caps = null }) {
    Object.assign(this, { owner, key, host, port, pollMs, caps });
    this.failures = 0;
    this.online = false;
    this.timer = null;
    this.stopped = false;
    this.busy = false;
  }

  start() {
    this.soon(0);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  soon(ms) {
    if (this.stopped) { return; }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.#tick(), ms);
    this.timer.unref?.();
  }

  async #tick() {
    if (this.stopped || this.busy) { return; }
    this.busy = true;
    try {
      const { resources, readMs } = await this.owner.read(this);
      if (this.stopped) { return; }
      this.failures = 0;
      if (!this.online) {
        this.online = true;
        this.owner.emit('status', { ev: 'status', key: this.key, online: true, host: this.host, port: this.port, mac: arpMac(this.host),
          identity: { di: this.key, types: ['oic.d.airconditioner'], protocol: PROTOCOL } });
      }
      this.owner.emit('state', { ev: 'state', key: this.key, resources, readMs });
    } catch (err) {
      if (this.stopped) { return; }
      this.failures += 1;
      const error = { code: err.code ?? 'connection', message: err.message, stage: 'reading' };
      if (this.failures === STALL_AFTER && this.online) {
        this.owner.emit('status', { ev: 'status', key: this.key, online: false, error: { ...error, stalled: true } });
      } else if (this.failures === OFFLINE_AFTER || (!this.online && this.failures === STALL_AFTER)) {
        this.owner.emit('status', { ev: 'status', key: this.key, online: false, error });
      }
      if (this.failures >= STALL_AFTER) { this.online = false; }
    } finally {
      this.busy = false;
      this.soon(this.pollMs);
    }
  }
}
