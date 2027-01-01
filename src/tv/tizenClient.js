import net from 'node:net';
/**
 * Samsung TVs (Tizen, 2016 and later) over their own local remote-control
 * channel: an HTTP info page on 8001 and a WebSocket on 8002. The owner
 * approves the connection once on the TV screen; the TV then hands out a
 * token that is kept in this plugin's folder.
 *
 * Nothing here uses the Samsung cloud.
 */
import dgram from 'node:dgram';
import WebSocket from 'ws';
import { ipControlAnswers, isSoundbar, isTvModelCode } from '../soundbar/client.js';

const APP_NAME = 'Homebridge Samsung Local';
const INFO_TIMEOUT_MS = 2500;

/** Whether something accepts a TCP connection there. */
export function portOpen(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (open) => { socket.destroy(); resolve(open); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** Device info from the TV, or null when no TV answers there. */
/**
 * soundbarPort: when given, an address that answers as a TV is also asked whether it is a
 * soundbar's IP control (the settings page and the scan only; a running TV is never asked).
 */
export async function tvInfo(host, { httpPort = 8001, timeoutMs = INFO_TIMEOUT_MS, soundbarPort = null } = {}) {
  try {
    const body = await tvInfoPage(host, { httpPort, timeoutMs });
    const d = body?.device;
    if (!d || typeof d !== 'object') {
      return null;
    }
    const mac = /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(d.wifiMac ?? '') ? d.wifiMac.toLowerCase().replace(/-/g, ':') : null;
    const named = isSoundbar({ model: d.modelName ?? d.model, type: d.type ?? body.type, name: d.name ?? body.name });
    // A TV's own model code ("QN65S90CAFXZA") is a TV: its port 1516 is not asked (issue #12).
    const tvModel = isTvModelCode(d.modelName) || isTvModelCode(d.model);
    const soundbar = named || (soundbarPort && !tvModel ? await ipControlAnswers(host, { port: soundbarPort }) : false);
    return {
      id: String(d.id ?? d.duid ?? d.udn ?? '').replace(/^uuid:/, '') || null,
      name: d.name ?? body.name ?? null,
      model: d.modelName ?? d.model ?? null,
      mac,
      tokenAuth: String(d.TokenAuthSupport ?? '').toLowerCase() === 'true',
      // Recent models answer while in standby and say so; older ones simply stop answering.
      power: d.PowerState ? (String(d.PowerState).toLowerCase() === 'on') : true,
      // As the TV wrote it, for the log: null when the model does not report it.
      powerState: d.PowerState ? String(d.PowerState) : null,
      pointer: pointerSupport(body),
      year: modelYear(body),
      oldRemote: oldRemoteModel(d.modelName ?? d.model, modelYear(body)),
      // A soundbar answers on the same page, and takes no TV pairing (2.0.32, issue #11).
      // Many call themselves a TV there; their IP control tells them apart (2.0.33).
      soundbar,
    };
  } catch {
    return null;
  }
}

/** The TV's own info page, as it sent it; null when it does not answer. */
export async function tvInfoPage(host, { httpPort = 8001, timeoutMs = INFO_TIMEOUT_MS } = {}) {
  try {
    const res = await fetch(`http://${host}:${httpPort}/api/v2/`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** The model year, from the platform code the TV gives ("16_JAZZL_UHD_BASIC" is a 2016 model). */
export function modelYear(body) {
  const m = /^(\d{2})_/.exec(String(body?.device?.model ?? ''));
  return m ? 2000 + Number(m[1]) : null;
}

/**
 * Whether this is a 2014 or 2015 model (H and J series, "UN40H6350", "UE55JU6400"). Those answer
 * on the info page, so a scan finds them, yet take a remote only over an older, encrypted channel
 * with a PIN, which this plugin does not speak: the "Allow" question never comes up on them.
 */
export function oldRemoteModel(model, year = null) {
  if (year !== null && year <= 2015) {
    return true;
  }
  return /^[A-Z]{2}\d{2,3}[HJ][A-Z]?\d{3,4}/i.test(String(model ?? '').trim());
}

/** The info page without anything that identifies the TV or the home: for a diagnostics file. */
export function tvInfoForDiagnostics(body) {
  const drop = new Set(['id', 'duid', 'udn', 'ip', 'wifiMac', 'ssid', 'name', 'developerIP', 'uri']);
  const clean = (o) => Object.fromEntries(Object.entries(o ?? {}).filter(([k]) => !drop.has(k)));
  return { ...clean(body), device: clean(body?.device) };
}

/**
 * Whether the TV takes a pointer (mouse) from a remote: its info page says so under
 * isSupport.remote_touchPad. Models without that list, and 2016 models whatever they list, do
 * not move a pointer from a remote; they are counted as not supporting it.
 */
export function pointerSupport(body) {
  // A 2016 model lists a touch pad (for Samsung's old phone app) yet moves no pointer from a
  // remote: seen on a real UA55KU7000. Its model year decides.
  const year = modelYear(body);
  if (year !== null && year <= 2016) {
    return false;
  }
  let list = body?.isSupport ?? body?.device?.isSupport;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = null; }
  }
  if (!list || typeof list !== 'object') {
    return false;
  }
  return String(list.remote_touchPad ?? '').toLowerCase() === 'true';
}

/**
 * The wake address of a TV, when one was written in its settings: an http or https address
 * that something on the TV's own network (another subnet or VLAN, where a broadcast from here
 * cannot reach) answers by sending the wake-up packet there. Null when none is set or it is not
 * a usable address, so the TV is woken as before.
 */
export function wakeUrlOf(entry) {
  const text = typeof entry?.tvWakeUrl === 'string' ? entry.tvWakeUrl.trim() : '';
  if (!text) {
    return null;
  }
  try {
    const url = new URL(text.replaceAll('{mac}', '00-00-00-00-00-00'));
    return url.protocol === 'http:' || url.protocol === 'https:' ? text : null;
  } catch {
    return null;
  }
}

/**
 * Switches a TV on through its wake address: one GET, "{mac}" replaced with the TV's MAC
 * address (aa:bb:cc:dd:ee:ff). Any 2xx answer counts as sent. The address itself is never put
 * in an error message, since it may carry a key of the relay.
 */
export async function wakeThroughUrl(url, mac, { timeoutMs = 5000, fetchFn = fetch } = {}) {
  let target = url;
  if (url.includes('{mac}')) {
    const hex = String(mac ?? '').replace(/[^0-9a-f]/gi, '').toLowerCase();
    if (hex.length !== 12) {
      throw Object.assign(new Error('the wake address needs the TV\'s MAC address, and none is known for this TV'), { code: 'no_mac' });
    }
    target = url.replaceAll('{mac}', encodeURIComponent(hex.match(/../g).join(':')));
  }
  let res;
  try {
    res = await fetchFn(target, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const why = err?.name === 'TimeoutError' ? `no answer within ${Math.round(timeoutMs / 1000)} s` : (err?.cause?.code ?? err?.code ?? 'it could not be reached');
    throw Object.assign(new Error(`the wake address did not answer (${why})`), { code: 'wake_url' });
  }
  await res.body?.cancel?.().catch(() => {});
  if (!res.ok) {
    throw Object.assign(new Error(`the wake address answered ${res.status}`), { code: 'wake_url' });
  }
}

/** Wake-on-LAN: the only way to switch on a TV that is fully off. */
export function wake(mac, { address = '255.255.255.255', port = 9, repeat = 3 } = {}) {
  const bytes = Buffer.from(String(mac).replace(/[^0-9a-f]/gi, ''), 'hex');
  if (bytes.length !== 6) {
    return Promise.reject(Object.assign(new Error('No MAC address is known for this TV.'), { code: 'no_mac' }));
  }
  const packet = Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(bytes)]);
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', (err) => { socket.close(); reject(err); });
    socket.bind(() => {
      socket.setBroadcast(true);
      let left = repeat;
      const send = () => socket.send(packet, port, address, (err) => {
        left -= 1;
        if (err || left <= 0) {
          socket.close();
          return err ? reject(err) : resolve();
        }
        return setTimeout(send, 100);
      });
      send();
    });
  });
}

/**
 * One remote-control channel to a TV. Opened on demand and closed after a
 * short idle time, so the TV is not kept awake by an open connection.
 */
export class TizenRemote {
  constructor({ host, token = null, wsPort = 8002, secure = true, idleMs = 20_000, connectMs = 8000, onToken = null, onKeyboard = null, onFieldText = null }) {
    Object.assign(this, { host, token, wsPort, secure, idleMs, connectMs, onToken, onKeyboard, onFieldText });
    this.socket = null;
    this.opening = null;
    this.idleTimer = null;
  }

  #url() {
    const name = Buffer.from(APP_NAME).toString('base64');
    const token = this.token ? `&token=${encodeURIComponent(this.token)}` : '';
    return `${this.secure ? 'wss' : 'ws'}://${this.host}:${this.wsPort}/api/v2/channels/samsung.remote.control?name=${name}${token}`;
  }

  /**
   * Open the channel. Without a token the TV shows "Allow" on its screen and
   * `waitMs` is how long the owner has to answer it.
   */
  open(waitMs = this.connectMs) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    this.opening ??= new Promise((resolve, reject) => {
      // The TV presents its own self-signed certificate on the local network.
      const socket = new WebSocket(this.#url(), { rejectUnauthorized: false, handshakeTimeout: this.connectMs });
      const fail = (code, message) => {
        clearTimeout(timer);
        socket.removeAllListeners();
        socket.on('error', () => {});
        socket.terminate();
        reject(Object.assign(new Error(message), { code }));
      };
      const timer = setTimeout(() => fail('tv_timeout', 'The TV did not confirm the connection in time.'), waitMs);
      socket.on('error', (err) => fail('tv_unreachable', `The TV did not accept the connection (${err.code ?? err.message}).`));
      socket.on('close', () => fail('tv_closed', 'The TV closed the connection.'));
      socket.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(String(raw)); } catch { return; }
        // The TV says when its on-screen keyboard opens and closes. Only the
        // fact is passed on, never what is typed.
        if (msg.event === 'ms.remote.imeStart' || msg.event === 'ms.remote.imeEnd') {
          this.textAnnounced = false; // every keyboard session starts with the announcement again
          this.onKeyboard?.(msg.event === 'ms.remote.imeStart');
          return;
        }
        // The TV says what its field holds when the keyboard opens (as base64 text): a field
        // reopened with text in it. It is passed on to be the starting text, never to the log.
        if (msg.event === 'ms.remote.imeUpdate') {
          if (typeof msg.data === 'string' && msg.data.length <= 8192 && /^[A-Za-z0-9+/]*={0,2}$/.test(msg.data)) {
            this.onFieldText?.(Buffer.from(msg.data, 'base64').toString('utf8'));
          }
          return;
        }
        if (msg.event === 'ms.channel.connect') {
          clearTimeout(timer);
          const token = msg.data?.token;
          if (token && String(token) !== this.token) {
            this.token = String(token);
            this.onToken?.(this.token);
          }
          socket.removeAllListeners('close');
          socket.removeAllListeners('error');
          socket.on('error', () => {});
          socket.on('close', () => { if (this.socket === socket) { this.socket = null; this.onKeyboard?.(false); } });
          this.socket = socket;
          this.textAnnounced = false;
          resolve();
        } else if (msg.event === 'ms.channel.unauthorized') {
          fail('tv_denied', 'The TV refused the connection. Allow it on the TV screen, or remove the old entry under Settings → General → External Device Manager → Device Connection Manager.');
        } else if (msg.event === 'ms.channel.timeOut') {
          fail('tv_timeout', 'Nobody answered the request on the TV screen.');
        }
      });
    }).finally(() => { this.opening = null; });
    return this.opening;
  }

  async key(code) {
    await this.open();
    this.#touch();
    await this.#send({ Cmd: 'Click', DataOfCmd: code, Option: 'false', TypeOfRemote: 'SendRemoteKey' });
  }

  /**
   * Move the TV's pointer by a distance, as a mouse would. The command shape is the one
   * samsungtvws uses (its move_cursor). Where the TV shows no pointer, nothing happens.
   */
  async pointer(dx, dy) {
    await this.open();
    this.#touch();
    await this.#send({ Cmd: 'Move', Position: { x: Math.round(dx), y: Math.round(dy), Time: '0' }, TypeOfRemote: 'ProcessMouseDevice' });
  }

  /** A mouse click where the pointer is, as Samsung's own phone app sends it. */
  async click() {
    await this.open();
    this.#touch();
    await this.#send({ Cmd: 'LeftClick', TypeOfRemote: 'ProcessMouseDevice' });
  }

  /** While `held`, the channel stays open: the TV can only say "keyboard opened" to a listener. */
  #touch() {
    clearTimeout(this.idleTimer);
    if (this.held) {
      return;
    }
    this.idleTimer = setTimeout(() => this.close(), this.idleMs);
    this.idleTimer.unref?.();
  }

  /** The channel is open now: a key goes straight through, whatever the last question to the TV said. */
  get connected() {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  hold(on) {
    this.held = Boolean(on);
    if (this.socket) {
      this.#touch();
    }
  }

  #send(params, method = 'ms.remote.control') {
    return new Promise((resolve, reject) => this.socket.send(JSON.stringify({ method, params }), (err) => (err ? reject(err) : resolve())));
  }

  /**
   * Put text into the field the TV's on-screen keyboard is open on. The whole
   * text is sent each time and replaces what the field holds; `done` then
   * closes the keyboard. Before the first text of a keyboard session the TV is
   * told that text is coming, as samsungtvws and atvr4samsung (both MIT) do:
   * without it some TVs add each text to the field instead of replacing it.
   */
  async text(value, { done = false } = {}) {
    await this.open();
    this.#touch();
    if (!this.textAnnounced) {
      await this.#send({ event: 'custom.remote.textReceived', to: 'broadcast' }, 'ms.channel.emit');
      this.textAnnounced = true;
    }
    await this.#send({ Cmd: Buffer.from(String(value), 'utf8').toString('base64'), DataOfCmd: 'base64', TypeOfRemote: 'SendInputString' });
    if (done) {
      await this.#send({ TypeOfRemote: 'SendInputEnd' });
    }
  }

  close() {
    clearTimeout(this.idleTimer);
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }
}

/**
 * The TV's media renderer (UPnP RenderingControl, port 9197): the same service Samsung's own phone
 * app uses for the volume. It answers only while the screen is on. Volume is 0 to 100.
 */
const DMR_PATH = '/upnp/control/RenderingControl1';
const DMR_SERVICE = 'urn:schemas-upnp-org:service:RenderingControl:1';

export function dmrCall(host, action, args = {}, { port = 9197, path = DMR_PATH, timeoutMs = 2500, request = null } = {}) {
  const inner = Object.entries({ InstanceID: 0, ...args }).map(([k, v]) => `<${k}>${v}</${k}>`).join('');
  const body = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${DMR_SERVICE}">${inner}</u:${action}></s:Body></s:Envelope>`;
  return new Promise((resolve, reject) => {
    const send = request ?? httpRequest;
    send({ host, port, path, method: 'POST', timeoutMs,
      headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPACTION: `"${DMR_SERVICE}#${action}"`, 'Content-Length': Buffer.byteLength(body) } }, body)
      .then(({ status, text }) => (status === 200 ? resolve(text) : reject(Object.assign(new Error(`the TV answered ${status}`), { code: 'refused' }))), reject);
  });
}

function httpRequest({ host, port, path, method, headers, timeoutMs }, body) {
  return import('node:http').then(({ default: http }) => new Promise((resolve, reject) => {
    const req = http.request({ host, port, path, method, headers, timeout: timeoutMs }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('the TV did not answer'), { code: 'timeout' })));
    req.on('error', reject);
    req.end(body);
  }));
}

/**
 * Where this TV's volume control (UPnP RenderingControl) answers, when it is not at the usual place:
 * 2014 and 2015 models keep it on port 7676 under a path that differs from model to model. The TV
 * is asked directly (a unicast SSDP search to it alone), then its description is read for the
 * control address. Returns { port, path }, or null when it does not say.
 */
export async function findRenderer(host, { ssdpPort = 1900, timeoutMs = 2500 } = {}) {
  const { default: dgram } = await import('node:dgram');
  const location = await new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const done = (value) => { clearTimeout(timer); try { sock.close(); } catch { /* closed */ } resolve(value); };
    const timer = setTimeout(() => done(null), timeoutMs);
    sock.on('error', () => done(null));
    sock.on('message', (msg) => {
      const loc = /^location:\s*(\S+)/im.exec(msg.toString('utf8'))?.[1];
      if (loc) {
        done(loc);
      }
    });
    const ask = ['M-SEARCH * HTTP/1.1', `HOST: ${host}:${ssdpPort}`, 'MAN: "ssdp:discover"', 'MX: 1',
      'ST: urn:schemas-upnp-org:service:RenderingControl:1', '', ''].join('\r\n');
    sock.send(Buffer.from(ask), ssdpPort, host, (err) => { if (err) { done(null); } });
  });
  if (!location) {
    return null;
  }
  let url;
  try {
    url = new URL(location);
  } catch {
    return null;
  }
  if (url.hostname !== host) {
    return null; // only the TV that was asked
  }
  try {
    const { text } = await httpRequest({ host, port: Number(url.port) || 80, path: url.pathname + url.search, method: 'GET', headers: {}, timeoutMs });
    const service = String(text).split(/<service>/i).find((block) => /RenderingControl/i.test(block));
    const control = /<controlURL>\s*([^<\s]+)\s*<\/controlURL>/i.exec(service ?? '')?.[1];
    if (!control) {
      return null;
    }
    const at = new URL(control, url);
    return { port: Number(at.port) || 80, path: at.pathname + at.search };
  } catch {
    return null;
  }
}

/** The volume now (0–100) and whether it is muted, or null when the renderer does not answer. */
export async function readVolume(host, opts = {}) {
  try {
    const [vol, mute] = await Promise.all([
      dmrCall(host, 'GetVolume', { Channel: 'Master' }, opts),
      dmrCall(host, 'GetMute', { Channel: 'Master' }, opts).catch(() => null),
    ]);
    const level = Number(/<CurrentVolume>(\d+)<\/CurrentVolume>/.exec(vol)?.[1]);
    const muted = mute ? /<CurrentMute>(1|true)<\/CurrentMute>/i.test(mute) : null;
    return Number.isFinite(level) ? { level, muted } : null;
  } catch {
    return null;
  }
}

/** Set the volume to a level (0–100). */
export function writeVolume(host, level, opts = {}) {
  const v = Math.max(0, Math.min(100, Math.round(Number(level) || 0)));
  return dmrCall(host, 'SetVolume', { Channel: 'Master', DesiredVolume: v }, opts);
}

/**
 * A key sequence typed in the settings, as steps: a key ("KEY_HOME" or "HOME") or a wait
 * ("wait 1000", in milliseconds, up to 10 s). Anything else is left out. At most 20 steps.
 */
export function parseSequence(text) {
  return String(text ?? '').split(/[,\n،]+/).map((x) => x.trim()).filter(Boolean).map((x) => {
    const wait = /^wait\s*(\d{1,5})$/i.exec(x);
    if (wait) {
      return { wait: Math.min(10_000, Number(wait[1])) };
    }
    const key = x.toUpperCase().replace(/^KEY_/, '');
    return /^[A-Z0-9_]{1,24}$/.test(key) ? { key: `KEY_${key}` } : null;
  }).filter(Boolean).slice(0, 20);
}
