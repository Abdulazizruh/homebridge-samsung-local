import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import { SamsungLocalPlatform } from '../src/platform.js';
import { PLATFORM_NAME } from '../src/settings.js';
import { pluginPaths, readJson } from '../src/storage.js';
import { TizenRemote, pointerSupport, tvInfo, wakeThroughUrl, wakeUrlOf } from '../src/tv/tizenClient.js';
import { makeApi, quietLog, tmpDir, waitFor } from './support.js';
import { fakeTv } from './support-tv.js';

test('TV: recognised by its info page; pairing yields a token that is reused', async (t) => {
  const tv = await fakeTv();
  t.after(tv.close);
  const info = await tvInfo('127.0.0.1', tv.ports);
  assert.deepEqual([info.id, info.model, info.mac, info.power, info.tokenAuth], ['tv-test-1', 'QA65TEST', 'aa:bb:cc:00:11:22', true, true]);
  assert.equal(await tvInfo('127.0.0.1', { httpPort: 1, timeoutMs: 300 }), null);

  let saved = null;
  const first = new TizenRemote({ host: '127.0.0.1', ...tv.ports, onToken: (x) => { saved = x; } });
  await first.key('KEY_MUTE');
  first.close();
  assert.equal(saved, '12345678');
  const second = new TizenRemote({ host: '127.0.0.1', ...tv.ports, token: saved });
  await second.key('KEY_VOLUP');
  second.close();
  await waitFor(() => tv.keys.length === 2);
  assert.deepEqual(tv.keys, ['KEY_MUTE', 'KEY_VOLUP']);
  assert.deepEqual(tv.tokens, [null, '12345678']);
});

test('TV: a refusal on the TV screen is reported as such', async (t) => {
  const tv = await fakeTv({ allow: false });
  t.after(tv.close);
  const remote = new TizenRemote({ host: '127.0.0.1', ...tv.ports });
  await assert.rejects(() => remote.key('KEY_MUTE'), { code: 'tv_denied' });
});

async function bootTv(tv, tvMode, storage = tmpDir(), extra = {}) {
  const api = makeApi(storage);
  const platform = new SamsungLocalPlatform(quietLog,
    { platform: PLATFORM_NAME, devices: [{ host: '127.0.0.1', id: 'tv-tv-test-1', type: 'tv', tvMode, name: 'Majlis TV', ...extra }] }, api,
    { tv: { ports: { ...tv.ports, screenPort: tv.screenPort ?? 1 }, pollMs: 60 }, appleRemote: { advertise: false }, createHelper: () => { throw new Error('a TV must not need the Python helper'); } });
  await platform.start();
  return { api, platform, storage };
}

test('TV as a tile: published on its own, power and remote keys reach the TV, token kept in the plugin folder', async (t) => {
  const tv = await fakeTv();
  const { api, platform, storage } = await bootTv(tv, 'tile');
  t.after(() => { platform.stop(); tv.close(); });
  assert.equal(api.external.length, 1);
  assert.equal(api.registered.length, 0);
  const handler = platform.tvs[0];
  const C = api.hap.Characteristic;
  const tile = handler.services.get('tv');
  await waitFor(() => tile.getCharacteristic(C.Active).value === 1);
  await tile.getCharacteristic(C.RemoteKey).handleSetRequest(C.RemoteKey.ARROW_UP);
  await handler.services.get('speaker').getCharacteristic(C.VolumeSelector).handleSetRequest(C.VolumeSelector.INCREMENT);
  await tile.getCharacteristic(C.Active).handleSetRequest(0);
  await waitFor(() => tv.keys.length === 3);
  assert.deepEqual(tv.keys, ['KEY_UP', 'KEY_VOLUP', 'KEY_POWER']);
  assert.equal(tile.getCharacteristic(C.Active).value, 0);
  assert.equal(readJson(pluginPaths(storage).tvTokens)['tv-tv-test-1'], '12345678');
});

test('TV as switches: inside the bridge, named after the TV, standby shown as off', async (t) => {
  const tv = await fakeTv({ power: 'standby' });
  const { api, platform } = await bootTv(tv, 'switches');
  t.after(() => { platform.stop(); tv.close(); });
  assert.equal(api.external.length, 0);
  assert.equal(api.registered.length, 1);
  const handler = platform.tvs[0];
  const C = api.hap.Characteristic;
  assert.equal(handler.services.get('power').getCharacteristic(C.ConfiguredName).value, 'Majlis TV');
  assert.equal(handler.services.get('volumeUp').getCharacteristic(C.ConfiguredName).value, 'Majlis TV Volume Up');
  await handler.poll();
  assert.equal(handler.services.get('power').getCharacteristic(C.On).value, false);
  // Standby still listens: switching on is a key press, not a wake-up packet.
  await handler.services.get('power').getCharacteristic(C.On).handleSetRequest(true);
  await waitFor(() => tv.keys.includes('KEY_POWER'));
});

test('TV tile follows the TV: switched with its own remote, the tile changes; the power toggle is never sent the wrong way', async (t) => {
  const tv = await fakeTv();
  const { api, platform } = await bootTv(tv, 'tile');
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  const C = api.hap.Characteristic;
  const active = handler.services.get('tv').getCharacteristic(C.Active);
  await waitFor(() => active.value === 1);
  // Someone switches the TV off with its own remote.
  tv.power = 'standby';
  await handler.poll();
  assert.equal(active.value, 0);
  // The tile is stale (still "off") while the TV was switched on again at the set:
  // asking for "on" must not send the toggle, which would switch it off.
  tv.power = 'on';
  await active.handleSetRequest(1);
  assert.deepEqual(tv.keys, []);
  assert.equal(active.value, 1);
  // Switched off from Apple Home: one key press, and a TV that has not followed yet is not believed...
  await active.handleSetRequest(0);
  assert.equal(active.value, 0);
  await handler.poll(); // the key is still on its way: the TV says "on" and is not believed yet
  assert.equal(active.value, 0);
  await waitFor(() => tv.keys.length === 1);
  assert.deepEqual(tv.keys, ['KEY_POWER']);
  await handler.poll();
  assert.equal(active.value, 0);
  // ...but once it agrees the wait is over, and a later change by its remote shows at the next look.
  tv.power = 'standby';
  await handler.poll();
  tv.power = 'on';
  await handler.poll();
  assert.equal(active.value, 1);
});

test('TV in deep sleep: a TV that named its power state and then answers without one is off, also after a restart', async (t) => {
  const tv = await fakeTv();
  const first = await bootTv(tv, 'tile');
  const C = first.api.hap.Characteristic;
  const handler = first.platform.tvs[0];
  const active = handler.services.get('tv').getCharacteristic(C.Active);
  await waitFor(() => active.value === 1);
  tv.power = 'standby';
  await handler.poll();
  assert.equal(active.value, 0);
  tv.power = null; // still answers, but no longer says anything about power
  await handler.poll();
  assert.equal(active.value, 0);
  assert.equal(readJson(pluginPaths(first.storage).tvFacts)['tv-tv-test-1'].reportsPower, true);
  first.platform.stop();
  // The bridge restarts while the TV sleeps: it must not come back as "on".
  const second = await bootTv(tv, 'tile', first.storage);
  t.after(() => { second.platform.stop(); tv.close(); });
  const again = second.platform.tvs[0];
  await again.poll();
  assert.equal(again.services.get('tv').getCharacteristic(C.Active).value, 0);
  tv.power = 'on';
  await again.poll();
  assert.equal(again.services.get('tv').getCharacteristic(C.Active).value, 1);
});

test('TV that never names its power state: on while it answers', async (t) => {
  const tv = await fakeTv({ power: null });
  const { api, platform } = await bootTv(tv, 'tile');
  t.after(() => { platform.stop(); tv.close(); });
  const active = platform.tvs[0].services.get('tv').getCharacteristic(api.hap.Characteristic.Active);
  await waitFor(() => active.value === 1);
});

test('TV remote: the channel stays open between presses and is closed when the TV goes off', async (t) => {
  const tv = await fakeTv();
  const { api, platform } = await bootTv(tv, 'tile');
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  const C = api.hap.Characteristic;
  const tile = handler.services.get('tv');
  await waitFor(() => tile.getCharacteristic(C.Active).value === 1);
  await tile.getCharacteristic(C.RemoteKey).handleSetRequest(C.RemoteKey.ARROW_UP);
  await new Promise((r) => { setTimeout(r, 150); });
  await tile.getCharacteristic(C.RemoteKey).handleSetRequest(C.RemoteKey.ARROW_DOWN);
  await waitFor(() => tv.keys.length === 2);
  assert.equal(tv.tokens.length, 1); // one connection served both presses
  assert.ok(handler.remote.idleMs >= 60_000);
  tv.power = 'standby';
  await handler.poll();
  assert.equal(handler.remote.socket, null);
});

test('TV keyboard: the TV says when its keyboard opens and closes, and a whole Arabic text reaches it', async (t) => {
  const tv = await fakeTv();
  tv.keyboardOpen = true;
  t.after(tv.close);
  const seen = [];
  const remote = new TizenRemote({ host: '127.0.0.1', ...tv.ports, token: 'abc', onKeyboard: (open) => seen.push(open) });
  t.after(() => remote.close());
  await remote.text('مكة 2026');
  await remote.text('مكة 2026', { done: true });
  const until = Date.now() + 2000;
  while (seen.length < 2 && Date.now() < until) { await new Promise((r) => setTimeout(r, 20)); }
  // The TV is told once that text is coming, then every text replaces the field.
  assert.deepEqual(tv.texts, ['<announce>', 'مكة 2026', 'مكة 2026', '<end>']);
  assert.deepEqual(tv.emits, ['custom.remote.textReceived']);
  assert.deepEqual(seen, [true, false]);
  assert.deepEqual(tv.keys, []);
  tv.say('ms.remote.imeStart'); // a second field: announced again
  while (seen.length < 3 && Date.now() < until) { await new Promise((r) => setTimeout(r, 20)); }
  await remote.text('a');
  await remote.text('ab');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(tv.texts.slice(4), ['<announce>', 'a', 'ab']);
});

test('iPhone remote typing: what the TV says back about its field is never typed again', async (t) => {
  const tv = await fakeTv();
  const storage = tmpDir();
  const { platform } = await bootTv(tv, 'tile', storage, { appleRemote: true });
  t.after(async () => { await platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  await waitFor(() => handler.phone && handler.on);
  assert.equal(handler.phone.name, 'Majlis TV +', 'beside a TV tile the second name is marked');
  handler.phone.emit('sessions', 1);
  await waitFor(() => tv.tokens.length > 0);

  tv.say('ms.remote.imeStart');
  await waitFor(() => handler.phone.keyboardOpen);
  handler.phone.emit('text', 'H');
  await waitFor(() => tv.texts.includes('H'));
  await waitFor(() => handler.fieldLength === 1); // the TV said back what it holds
  assert.equal(handler.phone.text, ''); // and that never changes what is typed next
  handler.phone.emit('text', 'Hh');
  await waitFor(() => tv.texts.includes('Hh'));
  assert.deepEqual(tv.texts, ['<announce>', 'H', 'Hh']);
});

test('iPhone remote option: its keys and typed text reach the TV, the TV keyboard reaches the phone, and switching it off leaves no file', async (t) => {
  const tv = await fakeTv();
  const storage = tmpDir();
  const { platform } = await bootTv(tv, 'tile', storage, { appleRemote: true });
  t.after(() => tv.close());
  const handler = platform.tvs[0];
  await waitFor(() => handler.phone && handler.on);
  const file = pluginPaths(storage).appleRemote;
  assert.match(readJson(file)['tv-tv-test-1'].pin, /^\d{4}$/);

  handler.phone.emit('sessions', 1); // a remote was opened on an iPhone
  await waitFor(() => tv.tokens.length > 0);
  tv.say('ms.remote.imeStart');
  await waitFor(() => handler.phone.keyboardOpen);
  handler.phone.emit('key', 'KEY_DOWN');
  handler.phone.emit('text', 'مك');
  handler.phone.emit('text', 'مكة');
  await waitFor(() => tv.texts.includes('مكة') && tv.keys.length === 1);
  assert.deepEqual(tv.keys, ['KEY_DOWN']);
  assert.equal(tv.texts.at(-1), 'مكة');
  tv.say('ms.remote.imeEnd');
  await waitFor(() => !handler.phone.keyboardOpen);
  const before = tv.texts.length;
  handler.phone.emit('text', 'late'); // the field is closed: nothing goes to the TV
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(tv.texts.length, before);
  await platform.stop();

  const second = await bootTv(tv, 'tile', storage); // option off
  await second.platform.stop();
  assert.equal(readJson(file), null);
});

test('a TV that does not name its power state: once its screen service was seen, a closed one means off', async (t) => {
  const tv = await fakeTv({ power: null });
  const screen = net.createServer((socket) => socket.destroy());
  await new Promise((r) => screen.listen(0, '127.0.0.1', r));
  tv.screenPort = screen.address().port;
  const { api, platform, storage } = await bootTv(tv, 'tile');
  t.after(() => { platform.stop(); tv.close(); });
  const C = api.hap.Characteristic;
  const tile = platform.tvs[0].services.get('tv');
  await waitFor(() => tile.getCharacteristic(C.Active).value === 1 && readJson(pluginPaths(storage).tvFacts)?.['tv-tv-test-1']?.screenPortSeen);
  await new Promise((r) => screen.close(r)); // the screen goes dark; the TV still answers on the network
  await waitFor(() => tile.getCharacteristic(C.Active).value === 0);
  assert.equal(platform.tvs[0].reachable, true);
});

test('iPhone remote as the only remote: with switches instead of a tile it carries the plain TV name', async (t) => {
  const tv = await fakeTv();
  const { platform } = await bootTv(tv, 'switches', tmpDir(), { appleRemote: true });
  t.after(async () => { await platform.stop(); tv.close(); });
  await waitFor(() => platform.tvs[0].phone);
  assert.equal(platform.tvs[0].phone.name, 'Majlis TV');
});

test('TV in Apple Home: the tile, the chosen switches, both or neither, and a switch no longer chosen leaves', async (t) => {
  const tv = await fakeTv();
  const storage = tmpDir();
  // The tile and two switches together.
  let { api, platform } = await bootTv(tv, 'tile', storage, { tvSwitches: ['mute', 'volumeUp', 'nonsense'] });
  t.after(() => tv.close());
  const S = api.hap.Service; const C = api.hap.Characteristic;
  let handler = platform.tvs[0];
  await waitFor(() => handler.on);
  assert.ok(handler.services.get('tv'), 'the tile is there');
  assert.deepEqual([...handler.services.keys()].filter((k) => !['tv', 'speaker'].includes(k) && !k.startsWith('input')).sort(), ['mute', 'volumeUp']);
  assert.equal(api.external.length, 1);
  assert.equal(api.registered.length, 1, 'the switches are one accessory inside the bridge');
  const group = api.registered[0].accessory;
  assert.deepEqual(group.services.filter((x) => x.UUID === S.Switch.UUID).map((x) => x.subtype).sort(), ['mute', 'volumeUp']);
  await handler.services.get('volumeUp').getCharacteristic(C.On).setValue(true); // one press, usable again by an automation
  await waitFor(() => tv.keys.includes('KEY_VOLUP'));
  await waitFor(() => handler.services.get('volumeUp').getCharacteristic(C.On).value === false);
  await platform.stop();

  // Only the remote like Apple TV, no switch: nothing of this TV is in Apple Home.
  ({ api, platform } = await bootTv(tv, 'switches', tmpDir(), { tvSwitches: [], appleRemote: true }));
  handler = platform.tvs[0];
  await waitFor(() => handler.phone && handler.on);
  assert.equal(api.external.length + api.registered.length, 0);
  handler.phone.emit('key', 'KEY_HOME');
  await waitFor(() => tv.keys.includes('KEY_HOME'));
  await platform.stop();

  // Settings from before the choice existed keep their four switches.
  ({ api, platform } = await bootTv(tv, 'switches', tmpDir()));
  assert.deepEqual([...platform.tvs[0].services.keys()].sort(), ['mute', 'power', 'volumeDown', 'volumeUp']);
  await platform.stop();
});

test('switchesOf: what a TV entry asks for', async () => {
  const { switchesOf } = await import('../src/homekit/tvAccessory.js');
  assert.deepEqual(switchesOf({ tvMode: 'tile' }), []);
  assert.deepEqual(switchesOf({ tvMode: 'switches' }), ['power', 'mute', 'volumeUp', 'volumeDown']);
  assert.deepEqual(switchesOf({ tvMode: 'switches', tvSwitches: [] }), []);
  assert.deepEqual(switchesOf({ tvMode: 'tile', tvSwitches: ['home', 'power', 'x'] }), ['power', 'home']);
});

test('a field opened again: the iPhone keyboard starts from the text the TV says it holds, so a backspace removes a real letter', async (t) => {
  const tv = await fakeTv();
  const { platform } = await bootTv(tv, 'tile', tmpDir(), { appleRemote: true });
  t.after(async () => { await platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  await waitFor(() => handler.phone && handler.on);
  handler.phone.emit('sessions', 1);
  await waitFor(() => tv.tokens.length > 0);

  tv.say('ms.remote.imeStart');
  tv.say('ms.remote.imeUpdate', Buffer.from('مكة', 'utf8').toString('base64')); // the field already holds a word
  await waitFor(() => handler.phone.keyboardOpen);
  assert.equal(handler.phone.text, 'مكة');
  tv.say('ms.remote.imeEnd');
  await waitFor(() => !handler.phone.keyboardOpen);

  tv.say('ms.remote.imeStart'); // a new, empty field: the TV says nothing, and the keyboard opens empty after a moment
  await waitFor(() => handler.phone.keyboardOpen);
  assert.equal(handler.phone.text, '');
  tv.say('ms.remote.imeUpdate', Buffer.from('جدة', 'utf8').toString('base64')); // the TV says it late, before anything was typed
  await waitFor(() => handler.phone.text === 'جدة');
  handler.phone.emit('text', 'جد'); // typing has begun
  await waitFor(() => tv.texts.includes('جد'));
  handler.phone.edited = true;
  tv.say('ms.remote.imeUpdate', Buffer.from('xyz', 'utf8').toString('base64')); // what the TV says after that changes nothing
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(handler.phone.text, 'جدة');
});

test('TV that was on: one unanswered question changes nothing, two in a row show it as off', async (t) => {
  const tv = await fakeTv();
  const { api, platform } = await bootTv(tv, 'tile');
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  const active = handler.services.get('tv').getCharacteristic(api.hap.Characteristic.Active);
  await waitFor(() => active.value === 1);
  tv.deaf = 1;
  await handler.poll();
  assert.equal(active.value, 1, 'one missed answer: still shown as on');
  await handler.poll();
  assert.equal(active.value, 1, 'it answered again');
  tv.deaf = 2;
  await handler.poll();
  await handler.poll();
  assert.equal(active.value, 0, 'silent twice in a row: off');
});

test('a power command never rests on an older answer: off for a TV already in standby sends no key', async (t) => {
  const tv = await fakeTv();
  const { api, platform } = await bootTv(tv, 'tile');
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  const active = handler.services.get('tv').getCharacteristic(api.hap.Characteristic.Active);
  await waitFor(() => active.value === 1);
  // Switched to standby with its own remote; the tile has not caught up, and the one
  // question asked before the command goes unanswered.
  tv.power = 'standby';
  tv.deaf = 1;
  await active.handleSetRequest(0);
  await new Promise((resolve) => { setTimeout(resolve, 400); }); // a key that was sent would have arrived by now
  assert.deepEqual(tv.keys, [], 'the toggle would have switched the TV on');
  assert.equal(tv.power, 'standby');
  assert.equal(active.value, 0);
});

test('iPhone remote, touch area as a pointer: movements reach the TV as mouse moves; arrows stay the default', async (t) => {
  const tv = await fakeTv();
  const { platform } = await bootTv(tv, 'tile', tmpDir(), { appleRemote: true, appleRemoteTouch: 'pointer' });
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  await waitFor(() => handler.phone);
  assert.equal(handler.phone.touch, 'pointer');
  handler.phone.emit('pointer', 24, -8);
  await waitFor(() => tv.moves?.length === 1);
  assert.deepEqual(tv.moves[0], ['Move', 24, -8]);
  assert.deepEqual(tv.keys, [], 'a movement presses no key');

  const plain = await fakeTv();
  const other = await bootTv(plain, 'tile', tmpDir(), { appleRemote: true });
  t.after(() => { other.platform.stop(); plain.close(); });
  await waitFor(() => other.platform.tvs[0].phone);
  assert.equal(other.platform.tvs[0].phone.touch, 'arrows');
});

test('iPhone remote, pointer: a tap right after moving clicks where the pointer is; later it is Select again', async (t) => {
  const tv = await fakeTv();
  const { platform } = await bootTv(tv, 'tile', tmpDir(), { appleRemote: true, appleRemoteTouch: 'pointer' });
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  await waitFor(() => handler.phone);
  handler.phone.emit('click');
  await waitFor(() => tv.moves?.some((m) => m[0] === 'LeftClick'));
  assert.deepEqual(tv.keys, [], 'no Select: the item under the pointer is clicked');
});

test('iPhone remote: a press while the TV is shown as off asks the TV at once, and each remote is told what became of its presses', async (t) => {
  const tv = await fakeTv();
  const { platform } = await bootTv(tv, 'tile', tmpDir(), { appleRemote: true });
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  await waitFor(() => handler.phone && handler.on);
  clearInterval(handler.timer); // only the press itself asks the TV from here on
  const from = { notes: [], note(kind, outcome) { this.notes.push(`${kind}:${outcome}`); } };

  // Switched on a moment ago, or one question missed: still shown as off.
  handler.on = false;
  handler.reachable = false;
  handler.phone.emit('key', 'KEY_DOWN', from);
  await waitFor(() => from.notes.length === 1);
  assert.deepEqual(from.notes, ['button:sent']);
  await waitFor(() => tv.keys.length === 1); // "sent" is noted when the key leaves; the TV reads it a moment later
  assert.deepEqual(tv.keys, ['KEY_DOWN']);
  assert.equal(handler.on, true, 'the fresh answer is shown too');

  // Really gone: the TV closed its channel, nothing is sent, and the log says why once.
  handler.remote.close();
  tv.deaf = 1000;
  handler.on = false;
  handler.reachable = false;
  handler.offCheckedAt = 0;
  quietLog.lines.length = 0;
  handler.phone.emit('key', 'KEY_UP', from);
  handler.phone.emit('pointer', 5, 5, from);
  await waitFor(() => from.notes.length === 3, 15_000);
  assert.deepEqual(from.notes.slice(1).sort(), ['button:off', 'move:off']);
  assert.deepEqual(tv.keys, ['KEY_DOWN']);
  assert.equal(quietLog.lines.filter(([, m]) => /not sent: the TV is shown as off/.test(m)).length, 1);
});

test('iPhone remote: a TV that stops answering the status question while its remote channel is open still gets every key', async (t) => {
  const tv = await fakeTv();
  const { platform } = await bootTv(tv, 'tile', tmpDir(), { appleRemote: true });
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  await waitFor(() => handler.phone && handler.on);
  const from = { notes: [], note(kind, outcome) { this.notes.push(`${kind}:${outcome}`); } };
  let open = 1; // a remote is open on an iPhone
  Object.defineProperty(handler.phone, 'sessions', { get: () => open, configurable: true });
  handler.phone.emit('sessions', open);
  handler.phone.emit('key', 'KEY_DOWN', from);
  await waitFor(() => tv.keys.length === 1);

  handler.keyAt = 0; // that key was long ago (a TV just sent a key is held on: see the next test)
  tv.deaf = 1000; // the TV keeps its screen on but stops answering the status question
  await waitFor(() => handler.on === false, 15_000);
  assert.equal(handler.remote.connected, true, 'the open channel is kept while the iPhone remote is in use');
  handler.phone.emit('key', 'KEY_UP', from);
  await waitFor(() => tv.keys.length === 2);
  assert.deepEqual(tv.keys, ['KEY_DOWN', 'KEY_UP']);
  assert.deepEqual(from.notes, ['button:sent', 'button:sent']);

  open = 0; // the remote was closed on the iPhone: nothing holds the channel now
  handler.phone.emit('sessions', open);
  tv.deaf = 0;
  tv.power = 'standby';
  await waitFor(() => handler.reachable === true && handler.on === false);
  await waitFor(() => handler.remote.connected === false);
});

test('a TV that stops answering just after taking a key is still shown as on, for a while', async (t) => {
  const tv = await fakeTv();
  const { api, platform } = await bootTv(tv, 'tile', tmpDir());
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  const C = api.hap.Characteristic;
  await waitFor(() => handler.on === true);
  // A 2014 TV changing its source stops answering for half a minute while its screen stays on.
  await handler.services.get('tv').getCharacteristic(C.RemoteKey).handleSetRequest(C.RemoteKey.ARROW_DOWN);
  await waitFor(() => tv.keys.includes('KEY_DOWN'));
  tv.deaf = 1000;
  await handler.poll();
  await handler.poll();
  assert.equal(handler.on, true, 'it took a key a moment ago: still on');
  handler.keyAt = Date.now() - 60_000; // the hold is over
  await handler.poll();
  await handler.poll();
  assert.equal(handler.on, false, 'still silent after the hold: off');
});

test('a 2014 or 2015 TV whose info page is silent is on while its key channel is open, and off when it closes', async (t) => {
  const net = await import('node:net');
  const tv = await fakeTv();
  const { platform } = await bootTv(tv, 'tile', tmpDir());
  const keys = net.createServer((sock) => sock.destroy());
  await new Promise((r) => { keys.listen(0, '127.0.0.1', r); });
  t.after(() => { platform.stop(); tv.close(); keys.close(); });
  const handler = platform.tvs[0];
  await waitFor(() => handler.on === true);
  handler.oldChannel = true;
  handler.ports = { ...handler.ports, oldKeyPort: keys.address().port };
  tv.deaf = 1000; // on an HDMI source: the info page says nothing for minutes
  for (let i = 0; i < 3; i += 1) { await handler.poll(); }
  await handler.poll({ sure: true });
  assert.equal(handler.on, true, 'its key channel answers: on');
  await new Promise((r) => { keys.close(r); }); // switched off: the key channel is gone too
  await handler.poll();
  await handler.poll();
  assert.equal(handler.on, false);
});

test('an iPhone remote opened on a TV shown as off: the TV is asked every 2 s, so the first presses reach it once it is on', async (t) => {
  const tv = await fakeTv({ power: 'standby' });
  const { platform } = await bootTv(tv, 'tile', tmpDir(), { appleRemote: true });
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  await waitFor(() => handler.phone && handler.reachable === true && handler.on === false);
  clearInterval(handler.timer); // the usual round is far apart: only the quick asking can find it on
  Object.defineProperty(handler.phone, 'sessions', { get: () => 1, configurable: true });
  handler.phone.emit('sessions', 1);
  tv.power = 'on'; // switched on with its own remote
  await waitFor(() => handler.on === true, 6000);
  const from = { notes: [], note(kind, outcome) { this.notes.push(`${kind}:${outcome}`); } };
  handler.phone.emit('key', 'KEY_DOWN', from);
  await waitFor(() => tv.keys.includes('KEY_DOWN'));
  assert.deepEqual(from.notes, ['button:sent']);
});

test('a 2014 or 2015 TV gets Smart Hub for the Home key, which it does not have', async (t) => {
  const tv = await fakeTv();
  const { api, platform } = await bootTv(tv, 'tile', tmpDir());
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  const C = api.hap.Characteristic;
  await waitFor(() => handler.on === true);
  const R = C.RemoteKey;
  await handler.services.get('tv').getCharacteristic(R).handleSetRequest(R.INFORMATION);
  await waitFor(() => tv.keys.length === 1);
  assert.deepEqual(tv.keys, ['KEY_HOME'], 'a newer TV: its Home key');
  handler.oldChannel = true;
  await handler.services.get('tv').getCharacteristic(R).handleSetRequest(R.INFORMATION);
  await waitFor(() => tv.keys.length === 2);
  assert.equal(tv.keys[1], 'KEY_CONTENTS');
});

test('an input that is an action (a menu, Smart Hub, a sequence) leaves the tile on the source, so it can be chosen again', async (t) => {
  const tv = await fakeTv();
  const { api, platform } = await bootTv(tv, 'tile', tmpDir());
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  const C = api.hap.Characteristic;
  await waitFor(() => handler.on === true);
  const active = handler.services.get('tv').getCharacteristic(C.ActiveIdentifier);
  const tvInput = handler.inputs.find((i) => i.steps.length === 1 && i.steps[0].key === 'KEY_TV');
  const home = handler.inputs.find((i) => i.steps.length === 1 && i.steps[0].key === 'KEY_HOME');
  await active.handleSetRequest(tvInput.id);
  active.updateValue(tvInput.id);
  await waitFor(() => tv.keys.includes('KEY_TV'));
  // Home: sent, then the tile goes back to the source.
  await active.handleSetRequest(home.id);
  active.updateValue(home.id);
  await waitFor(() => tv.keys.includes('KEY_HOME'));
  await waitFor(() => active.value === tvInput.id, 4000);
  // So Home can be chosen again, and is sent again.
  await active.handleSetRequest(home.id);
  await waitFor(() => tv.keys.filter((k) => k === 'KEY_HOME').length === 2);
  assert.equal(handler.inputNow, tvInput.id, 'the source stays the one chosen');
});

test('TV power: a retry after a failed press is sent, and so is a wish after the TV was switched by its own remote', async (t) => {
  const tv = await fakeTv({ power: 'standby' });
  const { api, platform } = await bootTv(tv, 'tile', tmpDir());
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  const C = api.hap.Characteristic;
  await waitFor(() => handler.reachable === true);
  const active = handler.services.get('tv').getCharacteristic(C.Active);
  const key = handler.remote.key.bind(handler.remote);
  let refuse = 1;
  handler.remote.key = (code) => (refuse-- > 0 ? Promise.reject(new Error('refused')) : key(code));
  await assert.rejects(active.handleSetRequest(1), 'the first press failed');
  await active.handleSetRequest(1); // asked again at once: sent, not taken for the second tile of a pair
  await waitFor(() => tv.keys.length >= 1);
  assert.deepEqual(tv.keys, ['KEY_POWER'], 'the retry reached the TV');
  assert.equal(tv.power, 'on');
  tv.power = 'standby'; // switched off with the TV's own remote
  await new Promise((r) => setTimeout(r, 1200));
  await active.handleSetRequest(1);
  await waitFor(() => tv.keys.length >= 2);
  assert.deepEqual(tv.keys, ['KEY_POWER', 'KEY_POWER'], 'a later wish asks the TV and presses again');
  assert.equal(tv.power, 'on');
});

test('TV power asked twice at once (the tile and the power switch): the toggle is pressed once', async (t) => {
  const tv = await fakeTv({ power: 'standby' });
  const { api, platform } = await bootTv(tv, 'both', tmpDir(), { tvSwitches: ['power'] });
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  const C = api.hap.Characteristic;
  await waitFor(() => handler.reachable === true);
  const active = handler.services.get('tv').getCharacteristic(C.Active);
  await Promise.all([active.handleSetRequest(1), active.handleSetRequest(1)]);
  await waitFor(() => tv.keys.length >= 1);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(tv.keys, ['KEY_POWER'], 'pressed once, so the TV stays on');
});

test('TV pointer: taken from the touch-pad line of the info page; older models without that list take arrows only', () => {
  const list = (pad) => ({ isSupport: JSON.stringify({ remote_available: 'true', remote_fourDirections: 'true', remote_touchPad: pad }) });
  assert.equal(pointerSupport(list('true')), true, 'a newer TV that says it has a touch pad');
  assert.equal(pointerSupport(list('false')), false);
  assert.equal(pointerSupport({ device: { modelName: 'UE55KU6075' } }), false, 'a 2016 model gives no such list');
  assert.equal(pointerSupport({ isSupport: '{broken' }), false);
});

test('TV pointer: what the TV says is kept, and one without a touch pad is not given the pointer', async (t) => {
  const tv = await fakeTv({ power: 'on' }); // its info page has no touch-pad line, as on older models
  const storage = tmpDir();
  const { platform } = await bootTv(tv, 'tile', storage);
  t.after(() => { platform.stop(); tv.close(); });
  await waitFor(() => readJson(pluginPaths(storage).tvFacts)?.['tv-tv-test-1']?.pointer === false);
  assert.equal(platform.tvs[0].pointer, false);
});

test('TV pointer: a 2016 model lists a touch pad but takes no pointer; its year decides', () => {
  const page = (model, pad) => ({ device: { model, modelName: 'UA55KU7000' }, isSupport: JSON.stringify({ remote_touchPad: pad }) });
  assert.equal(pointerSupport(page('16_JAZZL_UHD_BASIC', 'true')), false, 'UA55KU7000, seen on a real TV');
  assert.equal(pointerSupport(page('25_PONTUSM_QTV', 'true')), true);
  assert.equal(pointerSupport(page('22_KANTSU2E_UB2', 'true')), true);
});

test('TV permission: a press the TV accepts is remembered as allowed; a TV that turns the plugin away as refused', async (t) => {
  const tv = await fakeTv({ power: 'on' });
  const storage = tmpDir();
  const { api, platform } = await bootTv(tv, 'tile', storage);
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  const C = api.hap.Characteristic;
  await waitFor(() => handler.reachable === true);
  const remote = handler.services.get('tv').getCharacteristic(C.RemoteKey);
  await remote.handleSetRequest(C.RemoteKey.ARROW_UP);
  await waitFor(() => readJson(pluginPaths(storage).tvFacts)?.['tv-tv-test-1']?.allowed === true);
  tv.allow = false;
  handler.remote.close?.();
  await remote.handleSetRequest(C.RemoteKey.ARROW_UP).catch(() => {});
  await waitFor(() => readJson(pluginPaths(storage).tvFacts)?.['tv-tv-test-1']?.allowed === false);
});

test('TV switches as round buttons: outlets that press the TV keys, and switches again when set back', async (t) => {
  const tv = await fakeTv();
  t.after(() => tv.close());
  const storage = tmpDir();
  let { api, platform } = await bootTv(tv, 'switches', storage, { tvSwitches: ['mute', 'volumeUp'], switchShape: 'round' });
  const S = api.hap.Service; const C = api.hap.Characteristic;
  const group = api.registered[0].accessory;
  const kinds = () => group.services.filter((x) => x.subtype).map((x) => `${x.subtype}:${x.UUID === S.Outlet.UUID ? 'outlet' : 'switch'}`).sort();
  assert.deepEqual(kinds(), ['mute:outlet', 'volumeUp:outlet']);
  const handler = platform.tvs[0];
  await waitFor(() => handler.on);
  assert.equal(handler.services.get('volumeUp').getCharacteristic(C.OutletInUse).value, true);
  await handler.services.get('volumeUp').getCharacteristic(C.On).setValue(true);
  await waitFor(() => tv.keys.includes('KEY_VOLUP'));
  await platform.stop();
  ({ api, platform } = await bootTv(tv, 'switches', storage, { tvSwitches: ['mute', 'volumeUp'] }));
  t.after(() => platform.stop());
  // Same cached accessory, its buttons back to switches.
  const again = api.registered[0]?.accessory ?? platform.tvs[0].switchAccessory;
  assert.deepEqual(again.services.filter((x) => x.subtype).map((x) => `${x.subtype}:${x.UUID === S.Outlet.UUID ? 'outlet' : 'switch'}`).sort(), ['mute:switch', 'volumeUp:switch']);
});

test('TV key sequence: one switch presses its keys in turn, waits where written, and springs back', async (t) => {
  const tv = await fakeTv();
  const { api, platform } = await bootTv(tv, 'switches', tmpDir(), { tvSwitches: [], tvSequences: [{ name: 'Sound', keys: 'HOME, KEY_RIGHT, wait 300, enter, bogus key!' }] });
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  const C = api.hap.Characteristic;
  await waitFor(() => handler.on);
  const sw = handler.services.get('seq-sound');
  assert.equal(sw.displayName, 'Majlis TV Sound');
  const started = Date.now();
  await sw.getCharacteristic(C.On).handleSetRequest(true);
  assert.ok(Date.now() - started < 300, 'Apple Home is answered at once');
  await waitFor(() => tv.keys.length === 3, 4000);
  assert.deepEqual(tv.keys, ['KEY_HOME', 'KEY_RIGHT', 'KEY_ENTER'], 'the invalid step is left out');
  assert.ok(Date.now() - started >= 650, 'a gap between keys, and the written wait');
  await waitFor(() => sw.getCharacteristic(C.On).value === false);
});

test('TV volume slider: shows the level the TV has, and sets it to a number', async (t) => {
  const tv = await fakeTv();
  const calls = [];
  let level = 12;
  const request = async (opts, body) => {
    const action = /<u:(\w+)/.exec(body)[1];
    calls.push(action);
    if (action === 'SetVolume') { level = Number(/<DesiredVolume>(\d+)</.exec(body)[1]); }
    const text = action === 'GetVolume' ? `<CurrentVolume>${level}</CurrentVolume>` : action === 'GetMute' ? '<CurrentMute>0</CurrentMute>' : '';
    return { status: 200, text };
  };
  const api = makeApi(tmpDir());
  const platform = new SamsungLocalPlatform(quietLog,
    { platform: PLATFORM_NAME, devices: [{ host: '127.0.0.1', id: 'tv-tv-test-1', type: 'tv', tvMode: 'switches', tvSwitches: [], tvVolumeSlider: true, name: 'Majlis TV' }] }, api,
    { tv: { ports: { ...tv.ports, screenPort: 1 }, pollMs: 60, volumeOptions: { request } }, appleRemote: { advertise: false }, createHelper: () => { throw new Error('no helper'); } });
  await platform.start();
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  const C = api.hap.Characteristic;
  const slider = handler.services.get('volumeLevel');
  assert.equal(slider.displayName, 'Majlis TV Volume');
  await waitFor(() => slider.getCharacteristic(C.Brightness).value === 12);
  await slider.getCharacteristic(C.Brightness).handleSetRequest(30);
  assert.equal(level, 30);
  assert.ok(calls.includes('SetVolume'));
  level = 18; // changed with the TV's own remote
  await waitFor(() => slider.getCharacteristic(C.Brightness).value === 18);
});

test('TV volume slider on a 2014 or 2015 model: the TV is asked where its volume control answers, and the slider uses it', async (t) => {
  const http = await import('node:http');
  const dgram = await import('node:dgram');
  const tv = await fakeTv();
  let level = 9;
  // Its description and volume control, at a model's own path on another port.
  const upnp = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/smp_15_') {
        res.end('<root><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:ConnectionManager:1</serviceType><controlURL>/smp_20_</controlURL></service>'
          + '<service><serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType><controlURL>/smp_17_</controlURL></service></serviceList></device></root>');
        return;
      }
      if (req.method === 'POST' && req.url === '/smp_17_') {
        const action = /<u:(\w+)/.exec(body)[1];
        if (action === 'SetVolume') { level = Number(/<DesiredVolume>(\d+)</.exec(body)[1]); }
        res.end(action === 'GetVolume' ? `<CurrentVolume>${level}</CurrentVolume>` : action === 'GetMute' ? '<CurrentMute>0</CurrentMute>' : '');
        return;
      }
      res.statusCode = 404;
      res.end();
    });
  });
  await new Promise((r) => { upnp.listen(0, '127.0.0.1', r); });
  // The TV answers a search for its volume control with where its description is.
  const ssdp = dgram.createSocket('udp4');
  ssdp.on('message', (msg, from) => {
    if (/RenderingControl/.test(msg.toString())) {
      ssdp.send(Buffer.from(`HTTP/1.1 200 OK\r\nLOCATION: http://127.0.0.1:${upnp.address().port}/smp_15_\r\nST: urn:schemas-upnp-org:service:RenderingControl:1\r\n\r\n`), from.port, from.address);
    }
  });
  await new Promise((r) => { ssdp.bind(0, '127.0.0.1', r); });
  const api = makeApi(tmpDir());
  const platform = new SamsungLocalPlatform(quietLog,
    { platform: PLATFORM_NAME, devices: [{ host: '127.0.0.1', id: 'tv-tv-test-1', type: 'tv', tvMode: 'switches', tvSwitches: [], tvVolumeSlider: true, name: 'Majlis TV' }] }, api,
    { tv: { ports: { ...tv.ports, screenPort: 1 }, pollMs: 60, volumeOptions: { port: 1, ssdpPort: ssdp.address().port } }, appleRemote: { advertise: false }, createHelper: () => { throw new Error('no helper'); } });
  await platform.start();
  t.after(() => { platform.stop(); tv.close(); upnp.close(); ssdp.close(); });
  const handler = platform.tvs[0];
  const C = api.hap.Characteristic;
  const slider = handler.services.get('volumeLevel');
  await waitFor(() => slider.getCharacteristic(C.Brightness).value === 9, 6000);
  await slider.getCharacteristic(C.Brightness).handleSetRequest(30);
  assert.equal(level, 30);
  assert.deepEqual(handler.renderer, { port: upnp.address().port, path: '/smp_17_' });
});

test('TV tile: it starts on the first source, not on an action such as Smart Hub; a way through the Sources ribbon is a source', async (t) => {
  const tv = await fakeTv();
  const { api, platform } = await bootTv(tv, 'tile', tmpDir(), { tvInputs: [
    { name: 'Smart Hub', keys: 'CONTENTS' }, { name: 'Menu', keys: 'MENU' }, { name: 'HDMI 1', keys: 'SOURCE, wait 100, RIGHT, ENTER' }] });
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  const C = api.hap.Characteristic;
  await waitFor(() => handler.on === true);
  const active = handler.services.get('tv').getCharacteristic(C.ActiveIdentifier);
  const [hub, , hdmi] = handler.inputs;
  assert.equal(active.value, hdmi.id, 'the first source');
  await active.handleSetRequest(hub.id);
  active.updateValue(hub.id);
  await waitFor(() => tv.keys.includes('KEY_CONTENTS'));
  await waitFor(() => active.value === hdmi.id, 4000);
  await active.handleSetRequest(hdmi.id);
  active.updateValue(hdmi.id);
  await waitFor(() => tv.keys.includes('KEY_ENTER'), 4000);
  await new Promise((r) => { setTimeout(r, 1800); });
  assert.equal(active.value, hdmi.id, 'a source stays chosen');
});

test('TV sequences: names kept unique, empty or keyless ones left out', async () => {
  const { sequencesOf } = await import('../src/homekit/tvAccessory.js');
  const list = sequencesOf({ tvSequences: [{ name: 'Quran', keys: 'HOME,RIGHT' }, { name: 'quran', keys: 'HOME' }, { name: '', keys: 'HOME' }, { name: 'Wait only', keys: 'wait 500' }, { name: 'الأخبار', keys: 'HOME' }] });
  assert.deepEqual(list.map((q) => [q.subtype, q.name]), [['seq-quran', 'Quran'], ['seq-الأخبار', 'الأخبار']]);
});

test('a TV with the volume slider and no switch keeps its accessory at the next start', async (t) => {
  const storage = tmpDir();
  const config = { platform: PLATFORM_NAME, devices: [{ host: '127.0.0.1', id: 'tv-slider-1', type: 'tv', name: 'Majlis TV', tvMode: 'switches', tvSwitches: [], tvVolumeSlider: true }] };
  const first = makeApi(storage);
  const one = new SamsungLocalPlatform(quietLog, config, first, { tv: { ports: { httpPort: 1, wsPort: 1, secure: false }, pollMs: 60_000 } });
  await one.start();
  await one.stop();
  assert.equal(first.registered.length, 1);
  const second = makeApi(storage);
  const two = new SamsungLocalPlatform(quietLog, config, second, { tv: { ports: { httpPort: 1, wsPort: 1, secure: false }, pollMs: 60_000 } });
  t.after(() => two.stop());
  two.configureAccessory(first.registered[0].accessory);
  await two.start();
  assert.equal(second.unregistered.length, 0, 'before 2.0.0 it was removed here, and came back at the start after');
});

test('TV inputs: the usual four without any written; written ones replace them, unique and with valid keys only', async () => {
  const { inputsOf } = await import('../src/homekit/tvAccessory.js');
  assert.deepEqual(inputsOf({}).map((i) => [i.id, i.name, i.steps[0].key]),
    [[1, 'TV', 'KEY_TV'], [2, 'HDMI', 'KEY_HDMI'], [3, 'Sources', 'KEY_SOURCE'], [4, 'Home', 'KEY_HOME']]);
  const own = inputsOf({ tvInputs: [{ name: 'Apple TV', keys: 'HDMI1' }, { name: 'apple tv', keys: 'HDMI2' }, { name: '', keys: 'HDMI3' },
    { name: 'Nothing', keys: 'wait 500' }, { name: 'Console', keys: 'SOURCE, wait 800, RIGHT, ENTER' }] });
  assert.deepEqual(own.map((i) => [i.id, i.name]), [[1, 'Apple TV'], [2, 'Console']]);
  assert.deepEqual(own[1].steps, [{ key: 'KEY_SOURCE' }, { wait: 800 }, { key: 'KEY_RIGHT' }, { key: 'KEY_ENTER' }]);
  assert.equal(inputsOf({ tvInputs: [{ name: 'Nothing', keys: '' }] }).length, 4, 'a list with nothing valid leaves the usual four');
});

test('TV tile with written inputs: the tile lists them, one key goes at once and several go in turn', async (t) => {
  const tv = await fakeTv();
  const { api, platform } = await bootTv(tv, 'tile', tmpDir(), { tvInputs: [{ name: 'HDMI 1', keys: 'HDMI1' }, { name: 'Console', keys: 'SOURCE, wait 200, RIGHT, ENTER' }] });
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  const { Service, Characteristic: C } = api.hap;
  const tile = handler.services.get('tv');
  await waitFor(() => tile.getCharacteristic(C.Active).value === 1);
  const sources = handler.accessory.services.filter((x) => x.UUID === Service.InputSource.UUID);
  assert.deepEqual(sources.map((x) => x.getCharacteristic(C.ConfiguredName).value), ['HDMI 1', 'Console']);
  assert.equal(sources[0].getCharacteristic(C.InputSourceType).value, C.InputSourceType.HDMI);
  await tile.getCharacteristic(C.ActiveIdentifier).handleSetRequest(1);
  await waitFor(() => tv.keys.length === 1);
  await tile.getCharacteristic(C.ActiveIdentifier).handleSetRequest(2);
  await waitFor(() => tv.keys.length === 4, 4000);
  assert.deepEqual(tv.keys, ['KEY_HDMI1', 'KEY_SOURCE', 'KEY_RIGHT', 'KEY_ENTER']);
});

test('TV tile without written inputs keeps its four inputs and their keys', async (t) => {
  const tv = await fakeTv();
  const { api, platform } = await bootTv(tv, 'tile');
  t.after(() => { platform.stop(); tv.close(); });
  const handler = platform.tvs[0];
  const { Service, Characteristic: C } = api.hap;
  const tile = handler.services.get('tv');
  await waitFor(() => tile.getCharacteristic(C.Active).value === 1);
  assert.deepEqual(handler.accessory.services.filter((x) => x.UUID === Service.InputSource.UUID).map((x) => x.getCharacteristic(C.ConfiguredName).value),
    ['TV', 'HDMI', 'Sources', 'Home']);
  await tile.getCharacteristic(C.ActiveIdentifier).handleSetRequest(3);
  await waitFor(() => tv.keys.length === 1);
  assert.deepEqual(tv.keys, ['KEY_SOURCE']);
});

test('2014 and 2015 TV models are told apart: found by a scan, not offered a link', async () => {
  const { oldRemoteModel } = await import('../src/tv/tizenClient.js');
  for (const m of ['UN40H6350', 'UE55HU7500', 'UN55JS8500', 'UA48J5200', 'un40h6350']) {
    assert.equal(oldRemoteModel(m), true, m);
  }
  for (const m of ['UA55KU7000', 'QA50Q60D', 'QA65QN70F', 'QA75QN85D', 'QN77S95DAFXZA', 'QA65TEST', null, '']) {
    assert.equal(oldRemoteModel(m), false, String(m));
  }
  assert.equal(oldRemoteModel('ANY', 2015), true);
  assert.equal(oldRemoteModel('ANY', 2016), false);
});

// A TV that is fully off: nothing answers on its ports.
async function bootOffTv(extra, overrides = {}) {
  const tv = await fakeTv();
  const ports = { ...tv.ports, screenPort: 1 };
  tv.close();
  const api = makeApi(tmpDir());
  const platform = new SamsungLocalPlatform(quietLog,
    { platform: PLATFORM_NAME, devices: [{ host: '127.0.0.1', id: 'tv-tv-test-1', type: 'tv', tvMode: 'tile', name: 'Majlis TV', mac: 'AA-BB-CC-00-11-22', ...extra }] }, api,
    { tv: { ports, pollMs: 60, ...overrides }, appleRemote: { advertise: false }, createHelper: () => { throw new Error('a TV must not need the Python helper'); } });
  await platform.start();
  const handler = platform.tvs[0];
  await waitFor(() => handler.reachable === false);
  return { api, platform, handler, tile: handler.services.get('tv') };
}

async function relay(status = 200) {
  const asked = [];
  const server = http.createServer((req, res) => { asked.push(req.url); res.statusCode = status; res.end('ok'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { asked, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test('TV wake address (option): switching on from fully off calls it once, with {mac} filled in, and sends no broadcast', async (t) => {
  const r = await relay();
  const broadcasts = [];
  const { api, platform, tile } = await bootOffTv({ tvWakeUrl: `${r.url}/wake?mac={mac}` }, { wakeSend: async (mac) => { broadcasts.push(mac); } });
  t.after(() => { platform.stop(); r.close(); });
  await tile.getCharacteristic(api.hap.Characteristic.Active).handleSetRequest(1);
  assert.deepEqual(r.asked, ['/wake?mac=aa%3Abb%3Acc%3A00%3A11%3A22']);
  assert.deepEqual(broadcasts, []);
  assert.equal(tile.getCharacteristic(api.hap.Characteristic.Active).value, 1);
});

test('TV wake address: an error answer is a failed power-on, and the address is not written in the log', async (t) => {
  const r = await relay(500);
  const warnings = [];
  const { api, platform, tile } = await bootOffTv({ tvWakeUrl: `${r.url}/wake?key=secret` }, { wakeSend: async () => { throw new Error('no broadcast expected'); } });
  platform.log = { ...quietLog, warn: (m) => warnings.push(m) };
  platform.tvs[0].log = platform.log;
  t.after(() => { platform.stop(); r.close(); });
  await assert.rejects(() => tile.getCharacteristic(api.hap.Characteristic.Active).handleSetRequest(1));
  assert.equal(r.asked.length, 1);
  assert.match(warnings.join('\n'), /the wake address answered 500/);
  assert.doesNotMatch(warnings.join('\n'), /secret/);
});

test('TV wake address left out (the default): switching on from fully off sends the broadcast as before, and calls nothing', async (t) => {
  const r = await relay();
  const broadcasts = [];
  for (const extra of [{}, { tvWakeUrl: '' }, { tvWakeUrl: '   ' }, { tvWakeUrl: 'ftp://x/{mac}' }]) {
    const { api, platform, tile } = await bootOffTv(extra, { wakeSend: async (mac) => { broadcasts.push(mac); } });
    await tile.getCharacteristic(api.hap.Characteristic.Active).handleSetRequest(1);
    platform.stop();
  }
  r.close();
  assert.deepEqual(broadcasts, Array(4).fill('AA-BB-CC-00-11-22'));
  assert.deepEqual(r.asked, []);
});

test('TV wake address: read from the settings only when it is an http or https address', () => {
  assert.equal(wakeUrlOf({}), null);
  assert.equal(wakeUrlOf({ tvWakeUrl: ' ' }), null);
  assert.equal(wakeUrlOf({ tvWakeUrl: 'not a url' }), null);
  assert.equal(wakeUrlOf({ tvWakeUrl: 'file:///etc/passwd' }), null);
  assert.equal(wakeUrlOf({ tvWakeUrl: ' https://relay.local/wake/{mac} ' }), 'https://relay.local/wake/{mac}');
});

test('TV wake address with {mac} and no MAC known: said plainly, nothing called', async () => {
  let called = false;
  await assert.rejects(() => wakeThroughUrl('http://x/{mac}', null, { fetchFn: async () => { called = true; return { ok: true }; } }), { code: 'no_mac' });
  assert.equal(called, false);
  await wakeThroughUrl('http://x/plain', null, { fetchFn: async () => { called = true; return { ok: true }; } });
  assert.equal(called, true);
});
