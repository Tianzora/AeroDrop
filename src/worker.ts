import {
  PING_MAX_BODY_BYTES,
  SHARE_CODE_DO_TIMEOUT_MS,
  SHARE_CODE_REVOKE_MAX_GRACE_MS,
} from '../constants/signaling';
import {
  createIceConfigRateLimiter,
  getIceConfigRetryAfterSeconds,
} from '../services/iceConfigRateLimitPolicy';
import {
  createShareCodeRateLimiters,
  getShareCodeRetryAfterSeconds,
} from '../services/shareCodeRateLimitPolicy.ts';
import {
  SHARE_CODE_ERROR_MESSAGES,
  SHARE_CODE_FORBIDDEN_BODY,
  SHARE_CODE_TAKEN_BODY,
  SHARE_CODE_UNKNOWN_LOOKUP_RETRY_AFTER_SECONDS,
  isValidShareCodeSecretHash,
  normalizeShareCode,
  shareCodeErrorMessage,
  validateShareCodeCreatePayload,
} from '../services/shareCodeRegistry.ts';
import {
  isAllowedSameOriginRequest,
  isAllowedSameOriginWriteRequest,
} from '../services/signaling/httpOriginPolicy';
import { applyResponsePolicies } from '../services/signaling/httpPolicy';
import { readLimitedBody } from '../services/signaling/limitedRequestBody';
import { assessNetworkRisk } from '../services/signaling/networkRisk';
import { resolveSignalingClientKey } from '../services/signaling/requestContext';
import {
  rendezvousShardIndex,
  resolveSignalingShardCount,
  signalingShardName,
} from '../services/signaling/shardRouting';
import { readShareCodeBody } from '../services/signaling/shareCodeBody';
import {
  SHARE_CODE_DO_URL,
  SIGNALING_DO_NAME,
  SIGNALING_PATH,
  SignalingHub,
  json,
  signalingTelemetry,
  type Env,
} from './signalingHub';
import { handleIceConfig } from './turn';

export { SignalingHub };

// /api/ping 与 ICE 配置同量级（120 次/60s/isolate），直接复用同一限流工厂；
// 若将来两者预算需要分化，再拆独立策略。
const pingRateLimiter = createIceConfigRateLimiter();

// /api/share-code 的固定窗口预算（POST 10/10s、GET 30/10s）。
const shareCodeRateLimiters = createShareCodeRateLimiters();

const handleSignalingUpgrade = async (request: Request, env: Env): Promise<Response> => {
  if (request.method !== 'GET') {
    return new Response('Worker expected GET method', { status: 400 });
  }

  const upgradeHeader = request.headers.get('Upgrade');
  if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
    return new Response('Worker expected Upgrade: websocket', { status: 426 });
  }

  if (!isAllowedSameOriginRequest(request)) {
    return new Response('Forbidden', { status: 403 });
  }

  const url = new URL(request.url);
  const peerId = url.searchParams.get('peerId')?.trim() || '';
  if (!peerId) {
    return new Response('Missing peerId', { status: 400 });
  }

  // 同一个 peerId 永远路由到同一片：注册、消息转发、内部投递都依赖这条不变量。
  const shardCount = resolveSignalingShardCount(env.SIGNALING_SHARD_COUNT);
  const shardIndex = rendezvousShardIndex(peerId, shardCount);
  const shardName = signalingShardName(shardIndex);
  // 单例模式每个握手都记一条纯属噪声，只在真正分片时记录。
  if (shardCount > 1) {
    signalingTelemetry.record('signal_shard_selected', { shard: shardIndex, shardCount });
  }
  const hubId = env.SIGNALING_HUB.idFromName(shardName);
  const stub = env.SIGNALING_HUB.get(hubId);
  return await stub.fetch(request);
};

const handleNetworkCheck = (request: Request): Response => {
  if (!isAllowedSameOriginRequest(request)) {
    return json({ error: 'Forbidden' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }
  const networkRisk = assessNetworkRisk(request);
  return json(
    {
      isRisk: networkRisk.isRisk,
      reason: networkRisk.reason,
      details: networkRisk.details,
      isp: networkRisk.isp,
      country: networkRisk.country,
    },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      },
    },
  );
};

const handlePing = async (request: Request): Promise<Response> => {
  if (!isAllowedSameOriginRequest(request)) {
    return json({ error: 'Forbidden' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        Allow: 'POST',
      },
    });
  }

  const rateLimit = pingRateLimiter.consume(resolveSignalingClientKey(request.headers), Date.now());
  if (!rateLimit.allowed) {
    return new Response('Too Many Requests', {
      status: 429,
      headers: {
        'Retry-After': String(getIceConfigRetryAfterSeconds(rateLimit.retryAfterMs)),
        'Cache-Control': 'no-store',
      },
    });
  }

  const body = await readLimitedBody(request, PING_MAX_BODY_BYTES);
  if (!body.ok) {
    return body.tooLarge
      ? new Response('Payload Too Large', { status: 413, headers: { 'Cache-Control': 'no-store' } })
      : new Response('Bad Request', { status: 400 });
  }
  if (new TextDecoder().decode(body.bytes) !== 'ping') {
    return new Response('Bad Request', { status: 400 });
  }

  return new Response('pong', {
    headers: {
      'Content-Type': 'text/plain;charset=UTF-8',
      'Cache-Control': 'no-store',
    },
  });
};

const shareCodeJson = (data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response =>
  json(data, { status, headers: { 'Cache-Control': 'no-store', ...extraHeaders } });

const shareCodeRateLimitedResponse = (retryAfterMs: number): Response =>
  shareCodeJson(
    { error: 'Too Many Requests' },
    429,
    { 'Retry-After': String(getShareCodeRetryAfterSeconds(retryAfterMs)) },
  );

const callShareCodeStore = async (env: Env, body: Record<string, unknown>): Promise<Response | null> => {
  // 用显式 AbortController + 被引用的 setTimeout，而不是 AbortSignal.timeout：后者的定时器是
  // unref 的，在没有其它挂起句柄的宿主（Node 22 的测试进程）里事件循环会先清空，导致调用永远
  // 挂起。显式定时器保证超时一定会触发，同时在 finally 里清掉避免泄漏。
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SHARE_CODE_DO_TIMEOUT_MS);
  try {
    const hubId = env.SIGNALING_HUB.idFromName(SIGNALING_DO_NAME);
    const stub = env.SIGNALING_HUB.get(hubId);
    return await stub.fetch(
      new Request(SHARE_CODE_DO_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      }),
    );
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

const readStoreJson = async (response: Response): Promise<unknown | null> => {
  try {
    return await response.json();
  } catch {
    return null;
  }
};

const handleShareCodeCreate = async (request: Request, env: Env): Promise<Response> => {
  if (!isAllowedSameOriginWriteRequest(request)) {
    return shareCodeJson({ error: 'Forbidden' }, 403);
  }
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'POST', 'Cache-Control': 'no-store' },
    });
  }

  const rateLimit = shareCodeRateLimiters.post.consume(resolveSignalingClientKey(request.headers), Date.now());
  if (!rateLimit.allowed) {
    return shareCodeRateLimitedResponse(rateLimit.retryAfterMs);
  }

  const body = await readShareCodeBody(request);
  if (!body.ok && body.tooLarge) {
    return shareCodeJson({ error: 'Body too large' }, 413);
  }
  if (!body.ok) {
    return shareCodeJson({ error: 'Invalid JSON body' }, 400);
  }

  const validated = validateShareCodeCreatePayload(body.value);
  if (!validated.ok) {
    return shareCodeJson({ error: validated.error }, 400);
  }

  const storeResponse = await callShareCodeStore(env, {
    op: 'create',
    peerId: validated.peerId,
    secretHash: validated.secretHash,
    ...(validated.code ? { code: validated.code } : {}),
    ...(validated.ttlMs ? { ttlMs: validated.ttlMs } : {}),
    ...(validated.sessionProof ? { sessionProof: validated.sessionProof } : {}),
  });
  if (storeResponse === null) {
    return shareCodeJson({ error: SHARE_CODE_ERROR_MESSAGES.allocationFailed }, 503);
  }
  if (storeResponse.status === 403) {
    // 创建者无法证明自己持有该 peerId 的有效会话：拒绝抢占别人的身份。
    return shareCodeJson(SHARE_CODE_FORBIDDEN_BODY, 403);
  }
  if (storeResponse.status === 409) {
    return shareCodeJson(SHARE_CODE_TAKEN_BODY, 409);
  }
  if (!storeResponse.ok) {
    return shareCodeJson({ error: SHARE_CODE_ERROR_MESSAGES.allocationFailed }, 503);
  }

  const data = await readStoreJson(storeResponse);
  if (data === null) {
    return shareCodeJson({ error: SHARE_CODE_ERROR_MESSAGES.allocationFailed }, 503);
  }
  return shareCodeJson(data);
};

const handleShareCodeLookup = async (request: Request, env: Env): Promise<Response> => {
  if (!isAllowedSameOriginRequest(request)) {
    return shareCodeJson({ error: 'Forbidden' }, 403);
  }
  if (request.method !== 'GET') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'GET', 'Cache-Control': 'no-store' },
    });
  }

  const rateLimit = shareCodeRateLimiters.get.consume(resolveSignalingClientKey(request.headers), Date.now());
  if (!rateLimit.allowed) {
    return shareCodeRateLimitedResponse(rateLimit.retryAfterMs);
  }

  const code = normalizeShareCode(new URL(request.url).searchParams.get('code'));
  if (!code) {
    return shareCodeJson({ error: SHARE_CODE_ERROR_MESSAGES.invalidCode }, 400);
  }

  const storeResponse = await callShareCodeStore(env, { op: 'lookup', code });
  if (storeResponse === null) {
    return shareCodeJson({ error: SHARE_CODE_ERROR_MESSAGES.lookupFailed }, 503);
  }
  if (storeResponse.status === 404) {
    return shareCodeJson({ error: SHARE_CODE_ERROR_MESSAGES.notFoundOrExpired }, 404);
  }
  if (storeResponse.status === 429) {
    // 全局未知码预算在 shard 0 里判定；优先透传 store 的 Retry-After，缺失/非法才回退常量。
    const storeRetryAfter = storeResponse.headers.get('Retry-After')?.trim() ?? '';
    const retryAfterSeconds =
      /^\d+$/.test(storeRetryAfter) && Number(storeRetryAfter) >= 1
        ? Number(storeRetryAfter)
        : SHARE_CODE_UNKNOWN_LOOKUP_RETRY_AFTER_SECONDS;
    return shareCodeJson({ error: SHARE_CODE_ERROR_MESSAGES.rateLimited }, 429, {
      'Retry-After': String(retryAfterSeconds),
    });
  }
  if (!storeResponse.ok) {
    return shareCodeJson({ error: SHARE_CODE_ERROR_MESSAGES.lookupFailed }, 503);
  }

  const data = await readStoreJson(storeResponse);
  if (data === null) {
    return shareCodeJson({ error: SHARE_CODE_ERROR_MESSAGES.lookupFailed }, 503);
  }
  return shareCodeJson(data);
};

const handleShareCodeCredentialAction = async (
  request: Request,
  env: Env,
  rawCode: string,
  op: 'revoke' | 'resume',
): Promise<Response> => {
  if (!isAllowedSameOriginWriteRequest(request)) {
    return shareCodeJson({ error: 'Forbidden' }, 403);
  }
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'POST', 'Cache-Control': 'no-store' },
    });
  }

  const rateLimit = shareCodeRateLimiters.post.consume(resolveSignalingClientKey(request.headers), Date.now());
  if (!rateLimit.allowed) {
    return shareCodeRateLimitedResponse(rateLimit.retryAfterMs);
  }

  const code = normalizeShareCode(rawCode);
  if (!code) {
    return shareCodeJson({ error: SHARE_CODE_ERROR_MESSAGES.invalidCode }, 400);
  }

  const body = await readShareCodeBody(request);
  if (!body.ok && body.tooLarge) {
    return shareCodeJson({ error: 'Body too large' }, 413);
  }
  if (!body.ok) {
    return shareCodeJson({ error: 'Invalid JSON body' }, 400);
  }

  const payload = body.value as { peerId?: unknown; secretHash?: unknown; graceMs?: unknown };
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return shareCodeJson({ error: 'Body must be a JSON object' }, 400);
  }

  const peerId = typeof payload.peerId === 'string' ? payload.peerId.trim() : '';
  const secretHash = typeof payload.secretHash === 'string' ? payload.secretHash.toLowerCase() : '';
  if (!peerId || !isValidShareCodeSecretHash(secretHash)) {
    return shareCodeJson({ error: 'peerId and secretHash are required' }, 400);
  }

  const graceMs =
    op === 'revoke' && typeof payload.graceMs === 'number' && Number.isFinite(payload.graceMs)
      ? Math.min(Math.max(0, Math.floor(payload.graceMs)), SHARE_CODE_REVOKE_MAX_GRACE_MS)
      : 0;
  const storeResponse = await callShareCodeStore(env, {
    op,
    code,
    peerId,
    secretHash,
    ...(graceMs > 0 ? { graceMs } : {}),
  });
  if (storeResponse === null) {
    return shareCodeJson({ error: shareCodeErrorMessage(op) }, 503);
  }
  if (storeResponse.status === 403) {
    return shareCodeJson(SHARE_CODE_FORBIDDEN_BODY, 403);
  }
  if (storeResponse.status === 404) {
    return shareCodeJson({ error: SHARE_CODE_ERROR_MESSAGES.notFound }, 404);
  }
  if (!storeResponse.ok) {
    return shareCodeJson({ error: shareCodeErrorMessage(op) }, 503);
  }

  const data = await readStoreJson(storeResponse);
  if (data === null) {
    return shareCodeJson({ error: shareCodeErrorMessage(op) }, 503);
  }
  return shareCodeJson(data);
};

const handleShareCodeRevoke = (request: Request, env: Env, rawCode: string): Promise<Response> =>
  handleShareCodeCredentialAction(request, env, rawCode, 'revoke');

const handleShareCodeResume = (request: Request, env: Env, rawCode: string): Promise<Response> =>
  handleShareCodeCredentialAction(request, env, rawCode, 'resume');

const handleApiRequest = async (request: Request, env: Env, pathname: string): Promise<Response> => {
  switch (pathname) {
    case '/api/ice-config':
      return handleIceConfig(request, env);
    case '/api/network-check':
      return handleNetworkCheck(request);
    case '/api/ping':
      return handlePing(request);
    default:
      return new Response('Not Found', {
        status: 404,
        headers: {
          'Cache-Control': 'no-store',
        },
      });
  }
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const pathname = new URL(request.url).pathname;

    if (pathname === SIGNALING_PATH) {
      return await handleSignalingUpgrade(request, env);
    }

    if (pathname === '/api/share-code') {
      const response =
        request.method === 'GET'
          ? await handleShareCodeLookup(request, env)
          : await handleShareCodeCreate(request, env);
      return applyResponsePolicies(request, response);
    }

    const shareCodeRevokeMatch = /^\/api\/share-code\/([^/]+)\/revoke$/.exec(pathname);
    if (shareCodeRevokeMatch) {
      return applyResponsePolicies(
        request,
        await handleShareCodeRevoke(request, env, shareCodeRevokeMatch[1]),
      );
    }

    const shareCodeResumeMatch = /^\/api\/share-code\/([^/]+)\/resume$/.exec(pathname);
    if (shareCodeResumeMatch) {
      return applyResponsePolicies(
        request,
        await handleShareCodeResume(request, env, shareCodeResumeMatch[1]),
      );
    }

    if (pathname.startsWith('/api/')) {
      const response = await handleApiRequest(request, env, pathname);
      return applyResponsePolicies(request, response);
    }

    const assetResponse = await env.ASSETS.fetch(request);
    return applyResponsePolicies(request, assetResponse);
  },
};
