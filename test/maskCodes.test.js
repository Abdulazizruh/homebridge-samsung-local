import assert from 'node:assert/strict';
import test from 'node:test';
import { maskCodes } from '../.github/scripts/mask-codes.mjs';

test('pairing codes in a pasted log become stars, and the rest of the log stays as it was', () => {
  const log = [
    "  pincode: '***-**-***',",
    'Please add [Den TV 12AB] manually in Home app. Setup Code: 123-45-678',
    'Setup Payload: X-HM://0023ISYWYABCD',
    '│ 876-54-321 │',
    'Matter manual pairing code: 3497-011-2332',
    'Matter QR: MT:Y.K9042C00KA0648G00',
    'Setup Code: 12345678',
    '[12/12/2026, 14:25:17] Homebridge v2.5.1 (HAP v2.3.1) is running on port 48977.',
    'firmware 1.2.3-45-678-9 and a date 2026-12-13, a phone 555-0100',
  ].join('\n');
  const { text, count } = maskCodes(log);
  assert.equal(count, 6);
  for (const secret of ['123-45-678', '0023ISYWYABCD', '876-54-321', '3497-011-2332', 'Y.K9042C00KA0648G00', '12345678']) {
    assert.ok(!text.includes(secret), secret);
  }
  assert.ok(text.includes('Setup Code: ***-**-***'));
  assert.ok(text.includes('Setup Payload: X-HM://*********'));
  assert.ok(text.includes('Setup Code: ********'));
  assert.ok(text.includes('running on port 48977'));
  assert.ok(text.includes('firmware 1.2.3-45-678-9 and a date 2026-12-13, a phone 555-0100'));
});

test('a text without a pairing code is left alone, and one already starred is not counted again', () => {
  assert.deepEqual(maskCodes('The fan went to Turbo at 14:25.'), { text: 'The fan went to Turbo at 14:25.', count: 0 });
  assert.equal(maskCodes('Setup Code: ***-**-***').count, 0);
  assert.deepEqual(maskCodes(null), { text: '', count: 0 });
});
