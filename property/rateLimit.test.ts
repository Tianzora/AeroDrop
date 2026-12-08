import assert from 'node:assert/strict';

import { createFixedWindowRateLimiter } from '../services/fixedWindowRateLimit.ts';
import { forAll, int, record } from './runner.ts';

forAll(
  'rate limit: allowed count in one window never exceeds quota',
  record({ maxAttempts: int(1, 8), extra: int(0, 10), windowMs: int(1, 1_000) }),
  ({ maxAttempts, extra, windowMs }) => {
    const limiter = createFixedWindowRateLimiter({ maxAttempts, maxTrackedKeys: 1, windowMs });
    let allowed = 0;
    for (let attempt = 0; attempt < maxAttempts + extra; attempt += 1) {
      if (limiter.consume('client', 10_000).allowed) allowed += 1;
    }
    assert.equal(allowed, maxAttempts);
    const denied = limiter.consume('client', 10_000);
    assert.equal(denied.allowed, false);
    if (!denied.allowed) assert.ok(denied.retryAfterMs >= 1);
  },
);

forAll(
  'rate limit: denied until the window rolls, allowed at its boundary',
  record({ maxAttempts: int(1, 8), windowMs: int(1, 1_000) }),
  ({ maxAttempts, windowMs }) => {
    const limiter = createFixedWindowRateLimiter({ maxAttempts, maxTrackedKeys: 1, windowMs });
    const start = 20_000;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      assert.equal(limiter.consume('client', start).allowed, true);
    }
    assert.equal(limiter.consume('client', start).allowed, false);
    assert.equal(limiter.consume('client', start + windowMs - 1).allowed, false);
    assert.equal(limiter.consume('client', start + windowMs).allowed, true);
  },
);

forAll(
  'rate limit: key table is fail-closed and never exceeds its cap',
  record({ maxTrackedKeys: int(1, 4), keyCount: int(1, 8) }),
  ({ maxTrackedKeys, keyCount }) => {
    const limiter = createFixedWindowRateLimiter({
      maxAttempts: 10,
      maxTrackedKeys,
      windowMs: 1_000,
    });
    for (let index = 0; index < keyCount; index += 1) {
      const decision = limiter.consume(`key-${index}`, 30_000);
      assert.equal(decision.allowed, index < maxTrackedKeys);
    }
    assert.ok(limiter.getTrackedKeyCount() <= maxTrackedKeys);
    assert.equal(limiter.getTrackedKeyCount(), Math.min(keyCount, maxTrackedKeys));
  },
);
