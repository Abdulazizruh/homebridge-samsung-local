import http from 'node:http';
import { WebSocketServer } from 'ws';

/** A stand-in TV: the info page and the remote-control channel, without TLS. */
export async function fakeTv({ power = 'on', allow = true } = {}) {
  const tv = { keys: [], texts: [], tokens: [], emits: [], power, allow, keyboardOpen: false };
  const web = http.createServer((req, res) => {
    if (tv.deaf > 0) { tv.deaf -= 1; req.socket.destroy(); return; } // a question that goes unanswered
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ device: { id: 'uuid:tv-test-1', name: 'Living Room TV', modelName: 'QA65TEST', wifiMac: 'aa:bb:cc:00:11:22', TokenAuthSupport: 'true', ...(tv.power ? { PowerState: tv.power } : {}) } }));
  });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (socket, req) => {
    const token = new URL(req.url, 'http://x').searchParams.get('token');
    tv.tokens.push(token);
    if (!tv.allow) {
      socket.send(JSON.stringify({ event: 'ms.channel.unauthorized' }));
      return;
    }
    socket.send(JSON.stringify({ event: 'ms.channel.connect', data: token ? {} : { token: '12345678' } }));
    if (tv.keyboardOpen) { socket.send(JSON.stringify({ event: 'ms.remote.imeStart', data: 'x' })); }
    socket.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.method === 'ms.channel.emit') { tv.emits.push(msg.params.event); tv.texts.push('<announce>'); return; }
      if (msg.params.TypeOfRemote === 'SendInputString') {
        tv.texts.push(Buffer.from(msg.params.Cmd, 'base64').toString('utf8'));
        // A real TV says back what the field now holds.
        socket.send(JSON.stringify({ event: 'ms.remote.imeUpdate', data: msg.params.Cmd }));
        return;
      }
      if (msg.params.TypeOfRemote === 'SendInputEnd') {
        tv.texts.push('<end>');
        socket.send(JSON.stringify({ event: 'ms.remote.imeEnd' }));
        return;
      }
      if (msg.params.TypeOfRemote === 'ProcessMouseDevice') {
        (tv.moves ??= []).push(msg.params.Position ? [msg.params.Cmd, msg.params.Position.x, msg.params.Position.y] : [msg.params.Cmd]);
        return;
      }
      tv.keys.push(msg.params.DataOfCmd);
      if (msg.params.DataOfCmd === 'KEY_POWER') { tv.power = tv.power === 'on' ? 'standby' : 'on'; }
    });
  });
  await new Promise((r) => { web.listen(0, '127.0.0.1', r); });
  tv.ports = { httpPort: web.address().port, wsPort: wss.address().port, secure: false };
  tv.say = (event, data) => { for (const c of wss.clients) { c.send(JSON.stringify(data === undefined ? { event } : { event, data })); } };
  tv.close = () => { web.close(); for (const c of wss.clients) { c.terminate(); } wss.close(); };
  return tv;
}
