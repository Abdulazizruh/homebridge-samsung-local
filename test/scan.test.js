import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import http from 'node:http';
import test from 'node:test';
import { scanNetwork, scanNetworks, tidyName } from '../src/scan.js';

test('network scan: finds an appliance by the OCF question and a TV by its info page, each once', async (t) => {
  // An appliance: answers the OCF question.
  const appliance = dgram.createSocket('udp4');
  appliance.on('message', (msg, rinfo) => appliance.send(Buffer.from([0x50, 0x45, 0x53, 0x4c]), rinfo.port, rinfo.address));
  await new Promise((r) => appliance.bind(0, '127.0.0.1', r));
  // A TV: answers on its info page.
  const tv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ device: { id: 'uuid:tv-9', name: '[TV] Samsung 7 Series (55)', modelName: 'QA55TEST', wifiMac: 'aa:bb:cc:00:11:22', TokenAuthSupport: 'true', PowerState: 'on' } }));
  });
  await new Promise((r) => tv.listen(0, '127.0.0.1', r));
  t.after(() => { appliance.close(); tv.close(); });

  const found = await scanNetwork({ hosts: ['127.0.0.1'], ocfPort: appliance.address().port, tvPort: tv.address().port, waitMs: 300 });
  // The same address answered both ways: it is a TV, listed once.
  assert.deepEqual(found.appliances, []);
  assert.equal(found.tvs.length, 1);
  assert.equal(found.tvs[0].model, 'QA55TEST');

  const onlyAppliance = await scanNetwork({ hosts: ['127.0.0.1'], ocfPort: appliance.address().port, tvPort: 1, waitMs: 300, tvTimeoutMs: 300 });
  assert.deepEqual(onlyAppliance.appliances, ['127.0.0.1']);
  assert.deepEqual(onlyAppliance.tvs, []);
  assert.equal(onlyAppliance.asked, 1);
});

test('network scan: an appliance that wants the reply format stated, and misses the first question, is still found', async (t) => {
  const appliance = dgram.createSocket('udp4');
  let heard = 0;
  appliance.on('message', (msg, rinfo) => {
    // Accept option (number 17) present: the last option of the stated form is a one-byte value 60 (CBOR).
    const stated = msg[msg.length - 1] === 60;
    if (!stated) {
      return; // silent to the bare question, as some firmwares are
    }
    heard += 1;
    if (heard > 2) { // the first round (two stated forms) is lost
      appliance.send(Buffer.from([0x50, 0x45, 0x53, 0x4c]), rinfo.port, rinfo.address);
    }
  });
  await new Promise((r) => appliance.bind(0, '127.0.0.1', r));
  t.after(() => appliance.close());
  const found = await scanNetwork({ hosts: ['127.0.0.1'], ocfPort: appliance.address().port, tvPort: 1, waitMs: 300, tvTimeoutMs: 300 });
  assert.deepEqual(found.appliances, ['127.0.0.1']);
});

test('network scan: only private home networks, around this machine and known appliances', () => {
  const nets = scanNetworks(['192.168.5.20', '8.8.8.8', 'not-an-address'], {
    eth0: [{ family: 'IPv4', internal: false, address: '192.168.0.10' }],
    lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    wan: [{ family: 'IPv4', internal: false, address: '81.2.3.4' }],
    docker0: [{ family: 'IPv4', internal: false, address: '172.17.0.1' }],
  });
  assert.deepEqual(nets.bases, ['192.168.0', '192.168.5']);
});

test('a TV name is made safe for HomeKit', () => {
  assert.equal(tidyName('[TV] Samsung 7 Series (55)'), 'Samsung 7 Series 55');
  assert.equal(tidyName('  Living Room TV  '), 'Living Room TV');
  assert.equal(tidyName('[TV]'), 'Samsung TV');
});

test('announcing the iPhone remote: only real network interfaces count, never a container network or loopback', async () => {
  const { homeInterfaces } = await import('../src/scan.js');
  assert.deepEqual(homeInterfaces({
    lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    docker0: [{ family: 'IPv4', address: '172.17.0.1', internal: false }],
    'br-1a2b': [{ family: 'IPv4', address: '172.18.0.1', internal: false }],
    eth0: [{ family: 'IPv6', address: 'fe80::1', internal: false }, { family: 'IPv4', address: '192.168.1.20', internal: false }],
    wlan0: [{ family: 'IPv6', address: 'fe80::2', internal: false }],
  }), ['eth0']);
});

test('network scan: the older TCP 8888 look runs beside the other two, so silent addresses cost the slowest look, not the sum', async (t) => {
  const net = await import('node:net');
  // Every port takes the connection and then stays silent, as an address that never answers would.
  const stall = net.createServer(() => {});
  await new Promise((r) => stall.listen(0, '127.0.0.1', r));
  t.after(() => stall.close());
  const port = stall.address().port;
  const time = async (olderPort) => { const t0 = Date.now(); const f = await scanNetwork({ hosts: ['127.0.0.1'], ocfPort: 1, tvPort: port, olderPort, waitMs: 1000, tvTimeoutMs: 1000 }); return [Date.now() - t0, f] };
  const [base] = await time(1); // the older port closed: answered at once
  const [took, found] = await time(port); // the older port silent: waits its full 1.2 s
  assert.deepEqual([found.appliances, found.tvs, found.older], [[], [], []]);
  // One after the other the silent older port added its whole 1.2 s; side by side it hides inside the slower looks.
  assert.ok(took - base < 600, `silent older port added ${took - base} ms`);
});
