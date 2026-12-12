/**
 * Trial: Samsung TVs from 2014 and 2015 (H and J series). They take a remote
 * only over an older channel: a PIN shown on the TV's screen pairs once (HTTP
 * on port 8080), and keys then travel encrypted over a socket on port 8000.
 *
 * The encryption itself is not part of this plugin. It comes from the npm
 * library named below, which the owner installs by hand next to Homebridge;
 * without it these TVs stay "not supported". What is here is only the
 * conversation with the TV, written after that library's own (MIT), with this
 * plugin's timeouts and error handling.
 *
 * Nothing here uses the Samsung cloud.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import WebSocket from 'ws';

export const OLD_LIBRARY = 'samsung-remote-pin-paired';
const ENCRYPTION_PATH = `${OLD_LIBRARY}/lib/Pairing/Encryption/index.js`;
// The identity this plugin gives the TV: the same on every start, so the pairing holds.
const APP_ID = '721b6fce-4ee6-48ba-8045-955a539edadb';
const USER_ID = '654321';
const CHANNEL = '/com.samsung.companion';
const HTTP_TIMEOUT_MS = 6000;

const loaded = new Map();

/**
 * The library's encryption, or null where it is not installed. It is looked for beside this
 * plugin (where plugins are installed) and under each given folder's node_modules (the Homebridge
 * storage folder). A found one is kept; a missing one is looked for again each time, so installing
 * it needs no restart of the settings page.
 */
export function oldEncryption(roots = []) {
  const bases = [import.meta.url, ...roots.filter(Boolean).map((r) => path.join(r, 'package.json'))];
  for (const base of bases) {
    const key = String(base);
    if (loaded.has(key)) {
      return loaded.get(key);
    }
    try {
      const found = createRequire(base)(ENCRYPTION_PATH);
      if (typeof found?.encryptData === 'function' && typeof found?.generateServerHello === 'function') {
        loaded.set(key, found);
        return found;
      }
    } catch {
      // not installed there
    }
  }
  return null;
}

/** The one command that installs the library where this plugin finds it. */
export function oldInstallCommand(storagePath) {
  return `npm install --prefix "${storagePath}" ${OLD_LIBRARY}`;
}

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

async function call(url, options = {}, { fetchImpl = fetch, timeoutMs = HTTP_TIMEOUT_MS } = {}) {
  try {
    return await fetchImpl(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw fail('tv_unreachable', `The TV did not answer (${err.cause?.code ?? err.name ?? err.message}).`);
  }
}

function pairingUrl(host, port, step) {
  // The library this follows sends no device id here ("undefined"), and TVs accept it.
  return `http://${host}:${port}/ws/pairing?step=${step}&app_id=${APP_ID}&device_id=undefined`;
}

/** Ask the TV to show its PIN. */
export async function oldRequestPin(host, { pairPort = 8080, ...opts } = {}) {
  await call(`http://${host}:${pairPort}/ws/apps/CloudPINPage`, { method: 'POST' }, opts);
  const res = await call(`${pairingUrl(host, pairPort, 0)}&type=1`, {}, opts);
  if (!res.ok) {
    throw fail('tv_error', `The TV refused to start pairing (HTTP ${res.status}).`);
  }
}

async function authData(res) {
  try {
    return JSON.parse((await res.json()).auth_data);
  } catch {
    throw fail('tv_error', 'The TV answered the pairing in a form this plugin does not know.');
  }
}

/**
 * Finish pairing with the PIN on the TV's screen. Returns what later connections need
 * ({ sessionId, aesKey }); it is kept in this plugin's folder like a newer TV's token.
 */
export async function oldConfirmPin(host, pin, encryption, { pairPort = 8080, ...opts } = {}) {
  const json = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
  let hello;
  try {
    hello = encryption.generateServerHello(USER_ID, String(pin));
  } catch (err) {
    throw fail('tv_error', `The pairing could not be prepared (${err.message}).`);
  }
  const first = await authData(await call(pairingUrl(host, pairPort, 1),
    { ...json, body: JSON.stringify({ auth_Data: { auth_type: 'SPC', GeneratorServerHello: hello } }) }, opts));
  let helloOk = false;
  try {
    helloOk = encryption.parseClientHello(first.GeneratorClientHello) === 0;
  } catch {
    helloOk = false;
  }
  if (!helloOk) {
    throw fail('tv_pin_wrong', 'The TV did not accept this PIN.');
  }
  const second = await authData(await call(pairingUrl(host, pairPort, 2),
    { ...json, body: JSON.stringify({ auth_Data: { auth_type: 'SPC', request_id: first.request_id, ServerAckMsg: encryption.generateServerAcknowledge() } }) }, opts));
  let acked = false;
  try {
    acked = Boolean(encryption.parseClientAcknowledge(second.ClientAckMsg));
  } catch {
    acked = false;
  }
  if (!acked || !second.session_id) {
    throw fail('tv_error', 'The TV did not complete the pairing.');
  }
  const identity = { old: true, sessionId: second.session_id, aesKey: encryption.getKey() };
  // The PIN page is taken off the screen; a TV that keeps it is no failure.
  await call(`http://${host}:${pairPort}/ws/apps/CloudPINPage/run`, { method: 'DELETE' }, opts).catch(() => {});
  return identity;
}

/** Whether a stored pairing is one of these TVs' (an object), not a newer TV's token (a text). */
export function isOldIdentity(token) {
  return Boolean(token && typeof token === 'object' && token.sessionId && token.aesKey);
}

/**
 * The remote of one of these TVs, with the same shape as the newer TVs' remote: open, key, hold,
 * close. A pointer and typed text do not exist on this channel and are refused.
 */
export class OldRemote {
  constructor({ host, identity, roots = [], encryption = null, socketPort = 8000, idleMs = 20_000, connectMs = 8000, fetchImpl = fetch }) {
    this.host = host;
    this.identity = identity;
    this.roots = roots;
    this.encryption = encryption;
    this.socketPort = socketPort;
    this.idleMs = idleMs;
    this.connectMs = connectMs;
    this.fetchImpl = fetchImpl;
    this.socket = null;
    this.duid = null;
    this.opening = null;
    this.idleTimer = null;
    this.held = false;
  }

  #encrypt(payload) {
    return this.encryption.encryptData(this.identity.aesKey, this.identity.sessionId, payload);
  }

  #emit(socket, name, payload) {
    socket.send(`5::${CHANNEL}:${JSON.stringify({ name, args: [this.#encrypt(payload)] })}`);
  }

  open(waitMs = this.connectMs) {
    if (this.connected) {
      return Promise.resolve();
    }
    this.opening ??= this.#open(waitMs).finally(() => { this.opening = null; });
    return this.opening;
  }

  async #open(waitMs) {
    this.encryption ??= oldEncryption(this.roots);
    if (!this.encryption) {
      throw fail('tv_old_library', `This TV needs the "${OLD_LIBRARY}" library, which is not installed.`);
    }
    const opts = { fetchImpl: this.fetchImpl, timeoutMs: Math.min(waitMs, HTTP_TIMEOUT_MS) };
    const base = `http://${this.host}:${this.socketPort}`;
    await call(`${base}/common/1.0.0/service/startService?appID=com.samsung.companion`, {}, opts);
    const mask = String(await (await call(`${base}/socket.io/1`, {}, opts)).text()).split(':')[0];
    if (!/^[\w-]+$/.test(mask)) {
      throw fail('tv_error', 'The TV did not hand out a session for its remote channel.');
    }
    await new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://${this.host}:${this.socketPort}/socket.io/1/websocket/${mask}`, { handshakeTimeout: this.connectMs });
      const stop = (code, message) => {
        clearTimeout(timer);
        socket.removeAllListeners();
        socket.on('error', () => {});
        socket.terminate();
        reject(fail(code, message));
      };
      const timer = setTimeout(() => stop('tv_timeout', 'The TV did not open its remote channel in time. If it was reset or paired elsewhere, pair it again with a new PIN.'), waitMs);
      socket.on('error', (err) => stop('tv_unreachable', `The TV did not accept the connection (${err.code ?? err.message}).`));
      socket.on('close', () => stop('tv_closed', 'The TV closed the connection.'));
      socket.on('message', (raw) => {
        const data = String(raw);
        try {
          if (data === '1::') {
            socket.send(`1::${CHANNEL}`);
            this.#emit(socket, 'registerPush', { eventType: 'EMP', plugin: 'SecondTV' });
            this.#emit(socket, 'registerPush', { eventType: 'EMP', plugin: 'RemoteControl' });
            this.#emit(socket, 'callCommon', { method: 'POST', body: { plugin: 'NNavi', api: 'GetDUID', version: '1.000' } });
          } else if (data === '2::') {
            socket.send('2::'); // keep-alive
          } else if (data.startsWith(`5::${CHANNEL}:`)) {
            const event = JSON.parse(data.slice(`5::${CHANNEL}:`.length));
            if (event.name !== 'receiveCommon') {
              return;
            }
            const answer = JSON.parse(this.encryption.decryptData(this.identity.aesKey, event.args));
            if (answer.plugin === 'NNavi' && answer.api === 'GetDUID' && answer.result && !this.duid) {
              clearTimeout(timer);
              this.duid = answer.result;
              socket.removeAllListeners('close');
              socket.removeAllListeners('error');
              socket.on('error', () => {});
              socket.on('close', () => { if (this.socket === socket) { this.socket = null; this.duid = null; } });
              this.socket = socket;
              resolve();
            }
          }
        } catch {
          // An answer that cannot be read is left alone; the wait above ends a channel that never opens.
        }
      });
    });
  }

  async key(code) {
    await this.open();
    this.#touch();
    this.#emit(this.socket, 'callCommon', {
      method: 'POST',
      body: { plugin: 'RemoteControl', version: '1.000', api: 'SendRemoteKey', param1: this.duid, param2: 'Click', param3: code, param4: 'false' },
    });
  }

  async pointer() {
    throw fail('tv_old_no_pointer', 'This TV takes no pointer over its remote channel.');
  }

  async click() {
    throw fail('tv_old_no_pointer', 'This TV takes no pointer over its remote channel.');
  }

  async text() {
    throw fail('tv_old_no_text', 'This TV takes no typed text over its remote channel.');
  }

  #touch() {
    clearTimeout(this.idleTimer);
    if (this.held) {
      return;
    }
    this.idleTimer = setTimeout(() => this.close(), this.idleMs);
    this.idleTimer.unref?.();
  }

  get connected() {
    return this.socket?.readyState === WebSocket.OPEN && Boolean(this.duid);
  }

  hold(on) {
    this.held = Boolean(on);
    if (this.socket) {
      this.#touch();
    }
  }

  close() {
    clearTimeout(this.idleTimer);
    const socket = this.socket;
    this.socket = null;
    this.duid = null;
    socket?.close();
  }
}
