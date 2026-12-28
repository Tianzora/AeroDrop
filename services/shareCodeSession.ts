/**
 * 口令会话（单一权威客户端）：把 `/api/share-code` 的注册、查询、注销、恢复与 UI 解耦，
 * 并提供 E2E 可注入的覆盖点。
 *
 * 契约（与 Worker 的 `/api/share-code` 对齐）：
 * - 6 位数字；发送方可自定义（已被占用返回 taken）
 * - 注册成功后发送方用 secret 作为信令 token，服务端用 HMAC-SHA256(secret, peerId) 校验
 */

import { CONNECTION_TIMINGS } from '../constants/transfer.ts';
import { getAeroDropE2EHooks } from './e2eHooks';
import { toHex } from './hashUtils';
import { computeShareCodeSecretHash } from './shareCodeRegistry';

const SHARE_CODE_SECRET_BYTES = 32;
export const SHARE_CODE_DIGITS = 6;
const SHARE_CODE_PATTERN = /^\d{6}$/;

export type ShareCodeHttpOptions = {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
};

/** 32 字节随机 secret，作为信令 token。 */
export const createShareCodeSecret = (): string =>
  toHex(crypto.getRandomValues(new Uint8Array(SHARE_CODE_SECRET_BYTES)));

const isSixDigits = (value: unknown): value is string =>
  typeof value === 'string' && SHARE_CODE_PATTERN.test(value);

const resolveFetch = (options?: ShareCodeHttpOptions): typeof fetch =>
  options?.fetchImpl ?? fetch;

const resolveApiUrl = (options: ShareCodeHttpOptions | undefined, path: string): string =>
  (options?.baseUrl?.replace(/\/$/, '') ?? '') + path;

const readRetryAfterMs = (response: Response): number | undefined => {
  const header = response.headers.get('Retry-After');
  const seconds = header ? Number.parseInt(header, 10) : NaN;
  return Number.isFinite(seconds) ? Math.max(1, seconds) * 1000 : undefined;
};

export const isValidShareCode = (code: string): boolean => SHARE_CODE_PATTERN.test(code.trim());

export const normalizeShareCodeInput = (value: string): string =>
  value.replace(/[^0-9]/g, '').slice(0, SHARE_CODE_DIGITS);

export type ShareCodeFailureReason = 'taken' | 'rate-limited' | 'invalid' | 'timeout' | 'failed';

export type ShareCodeRequestResult =
  | { status: 'ok'; code: string; expiresAt: number; peerId: string; secret: string; secretHash: string }
  | { status: Exclude<ShareCodeFailureReason, 'invalid'>; retryAfterMs?: number };

/**
 * 发送方：生成随机 peerId + secret，登记口令（可请求自定义 6 位码）。
 */
export const requestShareCode = async (
  input: {
    peerId: string;
    requestedCode?: string;
    /** 可选有效期（秒），服务端限制 60..86400；不传按 1 小时。 */
    ttlSeconds?: number;
    /** 重新登记/续期时复用已有 secret，保持 peerId 与 HMAC 的绑定不变。 */
    secret?: string;
    /**
     * 该 peerId 当前有效会话的证明（来自先无口令注册 WS 时 registered 帧的 sessionProof）。
     * 服务端据此确认创建者确实拥有该 peerId，缺失或与绑定不符会被拒（403）。
     */
    sessionProof?: string;
  },
  options?: ShareCodeHttpOptions,
): Promise<ShareCodeRequestResult> => {
  if (input.requestedCode && !isSixDigits(input.requestedCode)) {
    return { status: 'failed' };
  }

  const secret = input.secret && input.secret.length >= 16 ? input.secret : createShareCodeSecret();
  const secretHash = await computeShareCodeSecretHash(secret, input.peerId);

  const hooks = getAeroDropE2EHooks();
  if (hooks?.createShareCodeOverride) {
    const override = hooks.createShareCodeOverride({
      peerId: input.peerId,
      secretHash,
      code: input.requestedCode,
      sessionProof: input.sessionProof,
    });
    if (!override || !isSixDigits(override.code)) {
      return { status: 'failed' };
    }
    return {
      status: 'ok',
      code: override.code,
      expiresAt: override.expiresAt,
      peerId: input.peerId,
      secret,
      secretHash,
    };
  }

  // 登记必须有超时兜底，否则挂住的请求会让屏幕共享初始化的单飞闸门永远无法释放。
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    CONNECTION_TIMINGS.SHARE_CODE_REGISTER_TIMEOUT_MS,
  );
  try {
    const response = await resolveFetch(options)(resolveApiUrl(options, '/api/share-code'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        peerId: input.peerId,
        secretHash,
        ...(input.requestedCode ? { code: input.requestedCode } : {}),
        ...(typeof input.ttlSeconds === 'number' ? { ttlSeconds: input.ttlSeconds } : {}),
        ...(input.sessionProof ? { sessionProof: input.sessionProof } : {}),
      }),
      cache: 'no-store',
      signal: controller.signal,
    });

    if (response.status === 409) {
      return { status: 'taken' };
    }
    if (response.status === 429) {
      return { status: 'rate-limited', retryAfterMs: readRetryAfterMs(response) };
    }
    if (!response.ok) {
      return { status: 'failed' };
    }

    const payload = (await response.json()) as { code?: unknown; expiresAt?: unknown };
    if (!isSixDigits(payload.code)) {
      return { status: 'failed' };
    }

    return {
      status: 'ok',
      code: payload.code,
      expiresAt: typeof payload.expiresAt === 'number' ? payload.expiresAt : Date.now() + 3_600_000,
      peerId: input.peerId,
      secret,
      secretHash,
    };
  } catch {
    return controller.signal.aborted ? { status: 'timeout' } : { status: 'failed' };
  } finally {
    clearTimeout(timeout);
  }
};

type ShareCodeCredentialAction = 'revoke' | 'resume';

const postShareCodeCredentialAction = async (
  input: { code: string; peerId: string; secretHash: string; graceMs?: number },
  action: ShareCodeCredentialAction,
  options?: ShareCodeHttpOptions,
): Promise<'ok' | 'forbidden' | 'not-found' | 'rate-limited' | 'failed'> => {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    CONNECTION_TIMINGS.SHARE_CODE_LOOKUP_TIMEOUT_MS,
  );
  try {
    const response = await resolveFetch(options)(
      resolveApiUrl(options, `/api/share-code/${encodeURIComponent(input.code)}/${action}`),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        signal: controller.signal,
        body: JSON.stringify({
          peerId: input.peerId,
          secretHash: input.secretHash,
          ...(input.graceMs && input.graceMs > 0 ? { graceMs: input.graceMs } : {}),
        }),
      },
    );

    if (response.status === 403) return 'forbidden';
    if (response.status === 404) return 'not-found';
    if (response.status === 429) return 'rate-limited';
    return response.ok ? 'ok' : 'failed';
  } catch {
    return 'failed';
  } finally {
    clearTimeout(timeout);
  }
};

/**
 * 发送方结束分享时注销口令。凭证不对/码已过期都当作「已失效」，不需要报错。
 */
export const revokeShareSession = async (
  input: {
    code: string;
    peerId: string;
    secret: string;
    /** >0 时服务端只登记待注销时间，窗口内可 resume（pagehide 用）。 */
    graceMs?: number;
  },
  options?: ShareCodeHttpOptions,
): Promise<boolean> => {
  if (!isSixDigits(input.code) || !input.peerId || !input.secret) {
    return false;
  }

  const secretHash = await computeShareCodeSecretHash(input.secret, input.peerId);
  const hooks = getAeroDropE2EHooks();
  if (hooks?.revokeShareCodeOverride) {
    return await hooks.revokeShareCodeOverride({
      code: input.code,
      peerId: input.peerId,
      secretHash,
    });
  }
  const status = await postShareCodeCredentialAction(
    { code: input.code, peerId: input.peerId, secretHash, graceMs: input.graceMs },
    'revoke',
    options,
  );
  return status === 'ok' || status === 'not-found' || status === 'forbidden';
};

/** 取消 pagehide 登记的待注销；返回 false 表示窗口已过或码已不属于当前凭证。 */
export const resumeShareSession = async (
  input: {
    code: string;
    peerId: string;
    secret: string;
  },
  options?: ShareCodeHttpOptions,
): Promise<boolean> => {
  if (!isSixDigits(input.code) || !input.peerId || !input.secret) {
    return false;
  }

  const secretHash = await computeShareCodeSecretHash(input.secret, input.peerId);
  const hooks = getAeroDropE2EHooks();
  if (hooks?.resumeShareCodeOverride) {
    return await hooks.resumeShareCodeOverride({
      code: input.code,
      peerId: input.peerId,
      secretHash,
    });
  }
  const status = await postShareCodeCredentialAction(
    { code: input.code, peerId: input.peerId, secretHash },
    'resume',
    options,
  );
  return status === 'ok';
};

/**
 * 从剪贴板文本里提取 6 位口令：可能是纯口令，也可能是带 `?code=` 的分享链接。
 * 口令一律 6 位（4 位旧格式不再支持），找不到返回 null。
 */
export const parseShareCodeFromClipboard = (text: string | null | undefined): string | null => {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (isValidShareCode(trimmed)) {
    return normalizeShareCodeInput(trimmed);
  }
  const match = trimmed.match(/[?&]code=(\d{6})(?:&|#|$)/);
  return match ? match[1] : null;
};

export type ShareCodeLookupResult =
  | { status: 'ok'; peerId: string }
  | { status: 'not-found' | 'timeout' | 'rate-limited' | 'failed' };

/**
 * 接收方：查询口令对应的发送方 peerId。
 * 区分「码不存在」与「查询本身失败（超时/限流/断网）」，避免弱网误报口令错误。
 */
export const lookupSharePeerIdResult = async (
  code: string,
  options?: ShareCodeHttpOptions,
): Promise<ShareCodeLookupResult> => {
  if (!isSixDigits(code)) {
    return { status: 'not-found' };
  }

  const hooks = getAeroDropE2EHooks();
  if (hooks?.resolveShareCodeOverride) {
    const peerId = hooks.resolveShareCodeOverride(code)?.peerId;
    return peerId ? { status: 'ok', peerId } : { status: 'not-found' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    CONNECTION_TIMINGS.SHARE_CODE_LOOKUP_TIMEOUT_MS,
  );
  try {
    const response = await resolveFetch(options)(
      resolveApiUrl(options, `/api/share-code?code=${encodeURIComponent(code)}`),
      { cache: 'no-store', signal: controller.signal },
    );
    if (response.status === 404) {
      return { status: 'not-found' };
    }
    if (response.status === 429) {
      return { status: 'rate-limited' };
    }
    if (!response.ok) {
      return { status: 'failed' };
    }
    const payload = (await response.json()) as { peerId?: unknown };
    return typeof payload.peerId === 'string' && payload.peerId.length > 0
      ? { status: 'ok', peerId: payload.peerId }
      : { status: 'not-found' };
  } catch {
    return { status: controller.signal.aborted ? 'timeout' : 'failed' };
  } finally {
    clearTimeout(timeout);
  }
};
