/**
 * Samsung soundbars (2023 and later, with "IP control" switched on in the SmartThings app) over
 * their own local channel: JSON-RPC 2.0 over HTTPS on TCP 1516, behind a certificate the soundbar
 * makes for itself. Nothing here uses the Samsung cloud, and nothing is pressed on the soundbar.
 *
 * What is known of the channel comes from community notes (ZtF/hass-samsung-soundbar-local and
 * andrew-snape/homebridge-samsung-soundbar-local, both MIT); the code here is this plugin's own.
 *
 * - "createAccessToken" without parameters hands out a token; every other call carries it as
 *   "AccessToken". The soundbar keeps one token: a new one, asked for by any other program,
 *   makes the old one fail. So the token is kept, and asked for again only when refused.
 * - powerControl, inputSelectControl and soundModeControl without their value read the state.
 * - The "Accept: application/json" header is needed: without it the soundbar answers 400.
 * - One request at a time: the soundbar does not take two at once.
 */
import https from 'node:https';

export const SOUNDBAR_PORT = 1516;
const TIMEOUT_MS = 8000;
const NOT_FOUND = -32601; // a method this model does not have
const MAX_STEPS = 25; // volume steps one change may take, where the model sets no level itself

/** The inputs a soundbar takes, as it names them, and as they read in the Home app. */
export const SOUNDBAR_INPUTS = [
  ['E_ARC', 'TV (eARC)'], ['ARC', 'TV (ARC)'], ['D_IN', 'Optical'], ['HDMI_IN1', 'HDMI 1'], ['HDMI_IN2', 'HDMI 2'],
  ['BT', 'Bluetooth'], ['WIFI_IDLE', 'Wi-Fi'],
];

export class SoundbarError extends Error {
  constructor(code, message, rpcCode = null) {
    super(message);
    this.code = code; // 'unreachable' | 'refused' | 'unsupported' | 'bad_answer'
    this.rpcCode = rpcCode;
  }
}

/** One JSON-RPC request; resolves the parsed body. */
function post(host, port, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request({
      host, port, method: 'POST', path: '/',
      // The soundbar's certificate is its own, made on the soundbar: it cannot be checked against anything.
      rejectUnauthorized: false,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Content-Length': Buffer.byteLength(data) },
      timeout: timeoutMs,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new SoundbarError('bad_answer', `the soundbar answered HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new SoundbarError('bad_answer', 'the soundbar sent an answer that could not be read'));
        }
      });
    });
    req.on('timeout', () => req.destroy(new SoundbarError('unreachable', 'no answer from the soundbar')));
    req.on('error', (err) => reject(err instanceof SoundbarError ? err
      : new SoundbarError('unreachable', err.code === 'ECONNREFUSED' ? 'IP control is not on for the soundbar (port 1516 is closed)' : `could not reach the soundbar (${err.code ?? err.message})`)));
    req.end(data);
  });
}

export class SoundbarClient {
  constructor({ host, port = SOUNDBAR_PORT, token = null, saveToken = () => {}, timeoutMs = TIMEOUT_MS, retryMs = 500 } = {}) {
    this.host = host;
    this.port = port;
    this.token = token;
    this.saveToken = saveToken;
    this.timeoutMs = timeoutMs;
    this.retryMs = retryMs;
    this.queue = Promise.resolve();
    this.has = { volumeControl: true, muteControl: true };
  }

  /** The answer's result, or an error that says what went wrong. */
  async #send(method, params) {
    const body = { jsonrpc: '2.0', method, id: 1, ...(params ? { params } : {}) };
    const answer = await post(this.host, this.port, body, this.timeoutMs);
    const error = answer?.error ?? (answer && !('result' in answer) ? answer : null);
    if (error) {
      const rpcCode = typeof error.code === 'number' ? error.code : null;
      throw new SoundbarError(rpcCode === NOT_FOUND ? 'unsupported' : 'refused', `the soundbar refused ${method}${error.message ? ` (${error.message})` : ''}`, rpcCode);
    }
    return answer.result ?? {};
  }

  /** A new token: the old one, if any, stops working on the soundbar. */
  async pair() {
    const result = await this.#send('createAccessToken');
    const token = result?.AccessToken;
    if (typeof token !== 'string' || !token) {
      throw new SoundbarError('bad_answer', 'the soundbar gave no token');
    }
    this.token = token;
    this.saveToken(token);
    return token;
  }

  /** One call at a time; a refused token is replaced once and the call sent again. */
  call(method, params = {}) {
    const run = async () => {
      for (let attempt = 0; ; attempt += 1) {
        if (!this.token) {
          await this.pair();
        }
        try {
          return await this.#send(method, { ...params, AccessToken: this.token });
        } catch (err) {
          if (err.code !== 'refused' || attempt >= 1) {
            throw err;
          }
          // Most often another program took a new token: ask for ours again, once.
          this.token = null;
          await new Promise((resolve) => { setTimeout(resolve, this.retryMs); });
        }
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  async power() { return String((await this.call('powerControl')).power ?? '') === 'powerOn'; }
  async setPower(on) { await this.call('powerControl', { power: on ? 'powerOn' : 'powerOff' }); }
  async volume() {
    const v = Number((await this.call('getVolume')).volume);
    return Number.isFinite(v) ? v : null;
  }
  async muted() { return Boolean((await this.call('getMute')).mute); }
  async input() {
    const v = (await this.call('inputSelectControl')).inputSource;
    return typeof v === 'string' && v ? v : null;
  }
  async setInput(source) { await this.call('inputSelectControl', { inputSource: source }); }
  async key(key) { await this.call('remoteKeyControl', { remoteKey: key }); }

  /** The level is set at once where the model takes it; otherwise stepped, at most MAX_STEPS steps. */
  async setVolume(level) {
    const target = Math.max(0, Math.min(100, Math.round(Number(level))));
    if (this.has.volumeControl) {
      try {
        await this.call('volumeControl', { volume: target });
        return;
      } catch (err) {
        if (err.code !== 'unsupported') { throw err; }
        this.has.volumeControl = false;
      }
    }
    let now = await this.volume();
    for (let steps = 0; now !== null && now !== target && steps < MAX_STEPS; steps += 1) {
      await this.key(now < target ? 'VOL_UP' : 'VOL_DOWN');
      now += now < target ? 1 : -1;
    }
  }

  async setMute(mute) {
    if (this.has.muteControl) {
      try {
        await this.call('muteControl', { mute: Boolean(mute) });
        return;
      } catch (err) {
        if (err.code !== 'unsupported') { throw err; }
        this.has.muteControl = false;
      }
    }
    if (await this.muted() !== Boolean(mute)) {
      await this.key('MUTE');
    }
  }
}

/** Whether an answer on port 1516 is the soundbar's JSON-RPC, not some other HTTPS service. */
export function readsAsSoundbarRpc(status, text) {
  if (status < 200 || status >= 300) {
    return false;
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return false;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return false;
  }
  return body.jsonrpc === '2.0' || 'result' in body || (body.error && typeof body.error === 'object') || typeof body.code === 'number';
}

/**
 * Whether a model name is a TV's own model code, with its screen size ("QN65S90CAFXZA",
 * "UE55TU7100", "QA65QN70F"). Such a model is a TV, whatever answers on port 1516 (issue #12).
 */
export function isTvModelCode(model) {
  return /^(Q[NAEH]|[UGK][QEAN]|UA|LS|HG|LH)\d{2}[A-Z]/i.test(String(model ?? '').trim());
}

/** Whether what answered on a Samsung TV's info page is a soundbar ("HW-Q990D", type "Samsung Soundbar"). */
export function isSoundbar(info) {
  const model = String(info?.model ?? info?.modelName ?? '').trim();
  const type = String(info?.type ?? info?.deviceType ?? '');
  const name = String(info?.name ?? '');
  return /^HW-/i.test(model) || /(^|_)SB$|sound\s*bar/i.test(model) || /sound\s*bar/i.test(type) || /sound\s*bar/i.test(name);
}

/**
 * Whether a soundbar's IP control answers at this address: an answer on its port (1516) that reads
 * as the soundbar's JSON-RPC (a result, an error, or the code it sends for a missing token). Any
 * other HTTPS answer there is not taken as a soundbar (2.0.35, issue #12: a TV was). Asked without
 * a token, with a read only call, so no token is taken from anyone and nothing changes on the
 * soundbar. Many soundbars call themselves a TV on the info page, so this is what tells them
 * apart (2.0.33, issue #11).
 */
export function ipControlAnswers(host, { port = SOUNDBAR_PORT, timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    const data = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'powerControl', params: {} });
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; resolve(ok); } };
    const req = https.request({
      host, port, method: 'POST', path: '/', rejectUnauthorized: false, timeout: timeoutMs,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (text.length < 65536) { text += chunk; } });
      res.on('end', () => done(readsAsSoundbarRpc(res.statusCode, text)));
      res.on('error', () => done(false));
    });
    req.on('timeout', () => { req.destroy(); done(false); });
    req.on('error', () => done(false));
    req.end(data);
  });
}
