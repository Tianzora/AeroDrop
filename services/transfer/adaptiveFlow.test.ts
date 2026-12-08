import test from 'node:test';
import assert from 'node:assert/strict';

import { deriveAdaptiveFlow } from './adaptiveFlow.ts';

test('uses stable route windows by LAN/WAN/relay route', () => {
  assert.deepEqual(
    deriveAdaptiveFlow({ isLan: true, isRelay: false, protocol: 'udp' }, 256 * 1024),
    { chunkSize: 128 * 1024, highWaterMark: 2 * 1024 * 1024, lowWaterMark: 512 * 1024 },
  );
  assert.deepEqual(
    deriveAdaptiveFlow({ isLan: false, isRelay: false, protocol: 'udp' }, 256 * 1024),
    { chunkSize: 64 * 1024, highWaterMark: 1024 * 1024, lowWaterMark: 256 * 1024 },
  );
  assert.deepEqual(
    deriveAdaptiveFlow({ isLan: false, isRelay: true, protocol: 'tcp' }, 256 * 1024),
    { chunkSize: 64 * 1024, highWaterMark: 1024 * 1024, lowWaterMark: 256 * 1024 },
  );
});

test('caps route chunk size at the negotiated SCTP maximum', () => {
  const lan = { isLan: true, isRelay: false, protocol: 'udp' };
  assert.equal(deriveAdaptiveFlow(lan).chunkSize, 64 * 1024);
  assert.equal(deriveAdaptiveFlow(lan, 16 * 1024).chunkSize, 16 * 1024);
  assert.equal(deriveAdaptiveFlow(lan, 64 * 1024).chunkSize, 64 * 1024);
  assert.equal(deriveAdaptiveFlow(lan, 256 * 1024).chunkSize, 128 * 1024);
});
