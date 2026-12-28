import test from 'node:test';
import assert from 'node:assert/strict';

import { CONNECTION_TIMINGS } from '../constants/transfer.ts';
import { computeShareCodeSecretHash } from './shareCodeRegistry.ts';
import {
  isValidShareCode,
  lookupSharePeerIdResult,
  normalizeShareCodeInput,
  parseShareCodeFromClipboard,
  requestShareCode,
  resumeShareSession,
  revokeShareSession,
} from './shareCodeSession.ts';

const PEER_ID = '6f1f0f4c-7b1a-4c5e-9f6a-2b3c4d5e6f70';
const VALID_SECRET = 's'.repeat(32);

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

const captureFetch = (factory: () => Response | Promise<Response>) => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return factory();
  }) as typeof fetch;
  return { impl, calls };
};

const readBody = (call: { init?: RequestInit }): Record<string, unknown> =>
  JSON.parse(String(call.init?.body ?? '{}')) as Record<string, unknown>;

test('parses six-digit codes from pasted text and share URLs', () => {
  assert.equal(parseShareCodeFromClipboard('123456'), '123456');
  assert.equal(parseShareCodeFromClipboard('  654321  '), '654321');
  assert.equal(parseShareCodeFromClipboard('https://example.com/?code=654321&view=share'), '654321');
  assert.equal(parseShareCodeFromClipboard('https://example.com/?foo=1&code=111222'), '111222');
  assert.equal(parseShareCodeFromClipboard('https://example.com/?code=1234'), null, '4-digit codes are gone');
  assert.equal(parseShareCodeFromClipboard('hello world'), null);
  assert.equal(parseShareCodeFromClipboard(''), null);
  assert.equal(parseShareCodeFromClipboard(null), null);
  assert.equal(parseShareCodeFromClipboard('1234567'), null);
  assert.equal(isValidShareCode('123456'), true);
  assert.equal(isValidShareCode('12345'), false);
  assert.equal(normalizeShareCodeInput('a1b2c3d4e5f6g7'), '123456');
});

test('requestShareCode posts registration, issues secret bound to peerId, and supports custom code/ttl', async () => {
  const { impl, calls } = captureFetch(() => jsonResponse({ code: '654321', expiresAt: 1234 }));

  const result = await requestShareCode(
    { peerId: PEER_ID, requestedCode: '654321', ttlSeconds: 3600 },
    { fetchImpl: impl, baseUrl: 'https://example.test/' },
  );

  assert.equal(result.status, 'ok');
  if (result.status !== 'ok') return;
  assert.equal(result.code, '654321');
  assert.equal(result.expiresAt, 1234);
  assert.match(result.secret, /^[0-9a-f]{64}$/);
  assert.equal(result.secretHash, await computeShareCodeSecretHash(result.secret, PEER_ID));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://example.test/api/share-code');
  assert.equal(calls[0].init?.method, 'POST');
  assert.deepEqual(readBody(calls[0]), {
    peerId: PEER_ID,
    secretHash: result.secretHash,
    code: '654321',
    ttlSeconds: 3600,
  });
});

test('requestShareCode 携带 sessionProof 时透传到请求体；403 归属拒绝映射为 failed', async () => {
  const sessionProof = 'b'.repeat(64);
  const ok = captureFetch(() => jsonResponse({ code: '654321', expiresAt: 1234 }));
  const result = await requestShareCode(
    { peerId: PEER_ID, sessionProof },
    { fetchImpl: ok.impl, baseUrl: 'https://example.test/' },
  );
  assert.equal(result.status, 'ok');
  assert.equal(ok.calls.length, 1);
  const body = readBody(ok.calls[0]);
  assert.equal(body.sessionProof, sessionProof);
  assert.equal(body.peerId, PEER_ID);

  // DO 侧拒绝归属证明（无 / 伪造 proof）返回 403：客户端归为 failed，不重试。
  const forbidden = captureFetch(() => jsonResponse({ error: 'forbidden' }, 403));
  assert.deepEqual(
    await requestShareCode({ peerId: PEER_ID }, { fetchImpl: forbidden.impl }),
    { status: 'failed' },
  );
});

test('requestShareCode rejects malformed requested code and maps 409/429/error/malformed payload', async () => {
  const { impl: unusedImpl, calls } = captureFetch(() => jsonResponse({}));
  assert.deepEqual(
    await requestShareCode({ peerId: PEER_ID, requestedCode: '12' }, { fetchImpl: unusedImpl }),
    { status: 'failed' },
  );
  assert.equal(calls.length, 0);

  const taken = captureFetch(() => jsonResponse({ error: 'code already in use' }, 409));
  assert.deepEqual(
    await requestShareCode({ peerId: PEER_ID, requestedCode: '123456' }, { fetchImpl: taken.impl }),
    { status: 'taken' },
  );

  const limited = captureFetch(() => jsonResponse({ error: 'Too Many Requests' }, 429, { 'Retry-After': '7' }));
  assert.deepEqual(
    await requestShareCode({ peerId: PEER_ID }, { fetchImpl: limited.impl }),
    { status: 'rate-limited', retryAfterMs: 7_000 },
  );

  const badStatus = captureFetch(() => jsonResponse({ error: 'bad request' }, 400));
  assert.deepEqual(await requestShareCode({ peerId: PEER_ID }, { fetchImpl: badStatus.impl }), { status: 'failed' });

  const malformed = captureFetch(() => jsonResponse({ code: 'nope' }));
  assert.deepEqual(await requestShareCode({ peerId: PEER_ID }, { fetchImpl: malformed.impl }), { status: 'failed' });

  const thrown = captureFetch(() => {
    throw new Error('network down');
  });
  assert.deepEqual(await requestShareCode({ peerId: PEER_ID }, { fetchImpl: thrown.impl }), { status: 'failed' });
});

test('requestShareCode aborts hung registration on timeout and returns timeout status', async () => {
  let signal: AbortSignal | null | undefined;
  const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    signal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () =>
        reject(new DOMException('The operation was aborted.', 'AbortError')),
      );
    });
  }) as typeof fetch;

  const result = await Promise.race([
    requestShareCode({ peerId: PEER_ID }, { fetchImpl: hangingFetch }),
    new Promise<never>((_resolve, reject) =>
      setTimeout(
        () => reject(new Error('requestShareCode did not abort on timeout')),
        CONNECTION_TIMINGS.SHARE_CODE_REGISTER_TIMEOUT_MS + 2_000,
      ),
    ),
  ]);

  assert.deepEqual(result, { status: 'timeout' });
  assert.equal(signal?.aborted, true);
});

test('lookupSharePeerIdResult distinguishes ok, not-found, rate-limited, failed, and invalid input', async () => {
  const ok = captureFetch(() => jsonResponse({ peerId: PEER_ID }));
  assert.deepEqual(await lookupSharePeerIdResult('123456', { fetchImpl: ok.impl }), {
    status: 'ok',
    peerId: PEER_ID,
  });
  assert.equal(ok.calls[0].url, '/api/share-code?code=123456');

  assert.deepEqual(await lookupSharePeerIdResult('12', { fetchImpl: ok.impl }), { status: 'not-found' });

  const notFound = captureFetch(() => jsonResponse({ error: 'not found' }, 404));
  assert.deepEqual(await lookupSharePeerIdResult('123456', { fetchImpl: notFound.impl }), { status: 'not-found' });

  const limited = captureFetch(() => jsonResponse({ error: 'Too Many Requests' }, 429));
  assert.deepEqual(await lookupSharePeerIdResult('123456', { fetchImpl: limited.impl }), { status: 'rate-limited' });

  const serverError = captureFetch(() => jsonResponse({ error: 'boom' }, 500));
  assert.deepEqual(await lookupSharePeerIdResult('123456', { fetchImpl: serverError.impl }), { status: 'failed' });
});

test('revokeShareSession and resumeShareSession send signed credentials and map statuses', async () => {
  const expectedHash = await computeShareCodeSecretHash(VALID_SECRET, PEER_ID);

  const revoked = captureFetch(() => jsonResponse({ revoked: false, deferredUntil: 1234 }));
  assert.equal(
    await revokeShareSession(
      { code: '123456', peerId: PEER_ID, secret: VALID_SECRET, graceMs: 60_000 },
      { fetchImpl: revoked.impl },
    ),
    true,
  );
  assert.equal(revoked.calls[0].url, '/api/share-code/123456/revoke');
  assert.deepEqual(readBody(revoked.calls[0]), {
    peerId: PEER_ID,
    secretHash: expectedHash,
    graceMs: 60_000,
  });

  const forbiddenRevoke = captureFetch(() => jsonResponse({ error: 'forbidden' }, 403));
  assert.equal(
    await revokeShareSession({ code: '123456', peerId: PEER_ID, secret: VALID_SECRET }, { fetchImpl: forbiddenRevoke.impl }),
    true,
  );

  const failedRevoke = captureFetch(() => jsonResponse({ error: 'boom' }, 500));
  assert.equal(
    await revokeShareSession({ code: '123456', peerId: PEER_ID, secret: VALID_SECRET }, { fetchImpl: failedRevoke.impl }),
    false,
  );

  const resumed = captureFetch(() => jsonResponse({ resumed: true, code: '123456' }));
  assert.equal(
    await resumeShareSession({ code: '123456', peerId: PEER_ID, secret: VALID_SECRET }, { fetchImpl: resumed.impl }),
    true,
  );
  assert.equal(resumed.calls[0].url, '/api/share-code/123456/resume');
  assert.deepEqual(readBody(resumed.calls[0]), { peerId: PEER_ID, secretHash: expectedHash });

  const expiredResume = captureFetch(() => jsonResponse({ error: 'forbidden' }, 403));
  assert.equal(
    await resumeShareSession({ code: '123456', peerId: PEER_ID, secret: VALID_SECRET }, { fetchImpl: expiredResume.impl }),
    false,
  );

  assert.equal(await revokeShareSession({ code: 'bad', peerId: '', secret: '' }, { fetchImpl: revoked.impl }), false);
  assert.equal(await resumeShareSession({ code: 'bad', peerId: '', secret: '' }, { fetchImpl: resumed.impl }), false);
});
