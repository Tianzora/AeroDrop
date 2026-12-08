import assert from 'node:assert/strict';

import {
  createSignalingSessionLimiter,
} from '../services/signalingRateLimitPolicy.ts';
import { planSignalingSessionSeat } from '../services/signaling/sessionSeat.ts';
import { type Gen, constant, forAll, int, oneOf, record, string } from './runner.ts';

forAll(
  'seat: takeover of the same client transfers the seat',
  record({
    isTakeover: oneOf(constant(true), constant(false)),
    existingClientKey: oneOf<string | null | undefined>(
      constant<string | null | undefined>(null),
      constant<string | null | undefined>(undefined),
      string(8) as Gen<string | null | undefined>,
    ),
    clientKey: string(8),
  }),
  ({ isTakeover, existingClientKey, clientKey }) => {
    const plan = planSignalingSessionSeat({ isTakeover, existingClientKey, clientKey });
    const expected = isTakeover && existingClientKey === clientKey ? 'transfer' : 'acquire';
    assert.equal(plan.kind, expected);
  },
);

forAll(
  'seat limiter: quota caps acquires and release makes room',
  record({ max: int(1, 12), extra: int(0, 5), clients: int(1, 4) }),
  ({ max, extra, clients }) => {
    const limiter = createSignalingSessionLimiter(max);
    let total = 0;
    for (let client = 0; client < clients; client += 1) {
      const key = `client-${client}`;
      let acquired = 0;
      for (let attempt = 0; attempt < max + extra; attempt += 1) {
        if (limiter.tryAcquire(key)) acquired += 1;
      }
      assert.equal(acquired, max);
      assert.equal(limiter.tryAcquire(key), false);
      total += acquired;
    }
    assert.equal(limiter.getActiveSessionCount(), total);
    assert.ok(limiter.getActiveSessionCount() <= max * clients);

    limiter.release('client-0');
    assert.equal(limiter.tryAcquire('client-0'), true);
    assert.equal(limiter.getActiveSessionCount(), total);
  },
);

forAll('seat limiter: restore counts but never lets max + 1 in', record({ max: int(1, 8) }), ({ max }) => {
  const limiter = createSignalingSessionLimiter(max);
  for (let index = 0; index < max; index += 1) limiter.restore('client');
  assert.equal(limiter.getActiveSessionCount(), max);
  assert.equal(limiter.tryAcquire('client'), false);
  assert.equal(limiter.getActiveSessionCount(), max);
});
