import assert from 'node:assert/strict';

import {
  allocateShareCode,
  createShareCodeRecord,
  generateShareCode,
  isShareCodeRecordExpired,
  normalizeShareCode,
} from '../services/shareCodeRegistry.ts';
import { forAll, digits, int, oneOf, record, string } from './runner.ts';

const SIX_DIGITS = /^\d{6}$/;

forAll('share code: generate → normalize roundtrip', int(0, 899_999), (nextInt) => {
  const code = generateShareCode(() => nextInt);
  assert.ok(SIX_DIGITS.test(code), `generated ${code}`);
  assert.equal(normalizeShareCode(code), code);
  assert.equal(normalizeShareCode(` \t${code}\n`), code);
});

forAll(
  'share code: normalize accepts exactly trimmed six digits',
  oneOf(digits(0, 9), string(12)),
  (raw) => {
    const trimmed = raw.trim();
    const expected = SIX_DIGITS.test(trimmed) ? trimmed : null;
    assert.equal(normalizeShareCode(raw), expected);
  },
);

forAll('share code: explicit collision is taken', int(0, 899_999), (nextInt) => {
  const code = generateShareCode(() => nextInt);
  const used = new Set<string>([code]);
  const result = allocateShareCode({
    peerId: 'peer-test',
    secretHash: 'a'.repeat(64),
    code,
    now: 1_000_000,
    tryInsert: (record) => {
      if (used.has(record.code)) return false;
      used.add(record.code);
      return true;
    },
  });
  assert.equal(result.status, 'taken');
});

forAll('share code: free explicit code binds normalized code', int(0, 899_999), (nextInt) => {
  const code = generateShareCode(() => nextInt);
  const result = allocateShareCode({
    peerId: 'peer-test',
    secretHash: 'a'.repeat(64),
    code: ` ${code} `,
    now: 1_000_000,
    tryInsert: () => true,
  });
  assert.equal(result.status, 'ok');
  if (result.status === 'ok') {
    assert.equal(result.record.code, code);
    assert.equal(result.record.expiresAt, 1_000_000 + 60 * 60 * 1000);
  }
});

forAll(
  'share code: ttl stays inside 60s..24h and expires by <= now',
  int(-1_000_000, 2_000_000_000),
  (ttlMs) => {
    const now = 5_000_000;
    const record = createShareCodeRecord({
      code: '123456',
      peerId: 'peer-test',
      secretHash: 'a'.repeat(64),
      now,
      ttlMs,
    });
    assert.ok(record.expiresAt >= now + 60 * 1000);
    assert.ok(record.expiresAt <= now + 24 * 60 * 60 * 1000);
    assert.equal(isShareCodeRecordExpired(record, record.expiresAt), true);
    assert.equal(isShareCodeRecordExpired(record, record.expiresAt - 1), false);
  },
);
