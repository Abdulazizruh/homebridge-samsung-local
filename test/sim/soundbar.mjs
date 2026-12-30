// A soundbar's IP control for tests: JSON-RPC 2.0 over HTTPS, one token at a time, as the real one.
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { racCredentials } from '../../src/legacy/rac.js';

export async function fakeSoundbar({ volumeControl = true, muteControl = true } = {}) {
  const cred = await racCredentials(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-')));
  const bar = { power: 'powerOn', volume: 12, mute: false, inputSource: 'E_ARC', token: null, issued: 0, calls: [], noAccept: 0 };
  let n = 0;
  const server = https.createServer({ cert: cred.cert, key: cred.key }, (req, res) => {
    let text = '';
    req.on('data', (c) => { text += c; });
    req.on('end', () => {
      if (!/application\/json/.test(req.headers.accept ?? '')) {
        bar.noAccept += 1;
        res.writeHead(400, { 'Content-Type': 'text/xml' }).end('<error/>');
        return;
      }
      const { method, params = {} } = JSON.parse(text);
      bar.calls.push({ method, params: { ...params, AccessToken: undefined } });
      const answer = (result) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
      const refuse = (code, message) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code, message } }));
      if (method === 'createAccessToken') {
        n += 1; bar.issued += 1; bar.token = `token-${n}`;
        answer({ AccessToken: bar.token });
        return;
      }
      if (params.AccessToken !== bar.token) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: -32700, message: 'Parse error' }));
        return;
      }
      switch (method) {
        case 'powerControl': if (params.power) { bar.power = params.power; } answer({ power: bar.power }); break;
        case 'getVolume': answer({ volume: bar.volume }); break;
        case 'getMute': answer({ mute: bar.mute }); break;
        case 'volumeControl': if (!volumeControl) { refuse(-32601, 'Method not found'); } else { bar.volume = params.volume; answer({ success: true }); } break;
        case 'muteControl': if (!muteControl) { refuse(-32601, 'Method not found'); } else { bar.mute = params.mute; answer({ success: true }); } break;
        case 'inputSelectControl': if (params.inputSource) { bar.inputSource = params.inputSource; } answer({ inputSource: bar.inputSource }); break;
        case 'remoteKeyControl':
          if (params.remoteKey === 'VOL_UP') { bar.volume += 1; } else if (params.remoteKey === 'VOL_DOWN') { bar.volume -= 1; } else if (params.remoteKey === 'MUTE') { bar.mute = !bar.mute; }
          answer({ success: true }); break;
        default: refuse(-32601, 'Method not found');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  bar.port = server.address().port;
  bar.close = () => new Promise((resolve) => server.close(resolve));
  // Another program takes a token: ours stops working.
  bar.steal = () => { n += 1; bar.token = `other-${n}`; };
  return bar;
}
