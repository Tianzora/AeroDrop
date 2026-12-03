/**
 * 口令会话：把「注册/兑换口令」与 UI 解耦，并提供 E2E 可注入的覆盖点。
 *
 * 契约（与 src/worker.ts 的 /api/share-code 对齐）：
 * - 6 位数字；发送方可自定义（已被占用返回 taken）
 * - 注册成功后发送方用 secret 作为信令 token，服务端用 HMAC(secret, peerId) 校验
 */

import { CONNECTION_TIMINGS } from '../constants/transfer.ts';
import { getAeroDropE2EHooks } from './e2eHooks';
import { resumeShareCode, revokeShareCode } from './shareCodeClient';

const toHex = (buffer: ArrayBuffer): string =>
  Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');

/** 32 字节随机 secret，作为信令 token。 */
const createShareSecret = (): string => toHex(crypto.getRandomValues(new Uint8Array(32)).buffer);

/** 与 Worker 的 SignalingHub 一致：HMAC-SHA256(key = secret, message = peerId)。 */
const computeShareSecretHash = async (secret: string, peerId: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(peerId));
  return toHex(signature);
};

export const SHARE_CODE_DIGITS = 6;

const SHARE_CODE_PATTERN = /^\d{6}$/;

export const isValidShareCode = (code: string): boolean => SHARE_CODE_PATTERN.test(code.trim());

export const normalizeShareCodeInput = (value: string): string =>
  value.replace(/[^0-9]/g, '').slice(0, SHARE_CODE_DIGITS);

export type ShareCodeFailureReason = 'taken' | 'rate-limited' | 'invalid' | 'timeout' | 'failed';

export type ShareCodeRequestResult =
  | { status: 'ok'; code: string; expiresAt: number; peerId: string; secret: string; secretHash: string }
  | { status: Exclude<ShareCodeFailureReason, 'invalid'>; retryAfterMs?: number };

const isSixDigits = (value: unknown): value is string =>
  typeof value === 'string' && SHARE_CODE_PATTERN.test(value);

/**
 * 发送方：生成随机 peerId + secret，登记口令（可请求自定义 6 位码）。
 */
export const requestShareCode = async (input: {
  peerId: string;
  requestedCode?: string;
  /** 可选有效期（秒），服务端限制 60..86400；不传按 1 小时。 */
  ttlSeconds?: number;
  /** 重新登记/续期时复用已有 secret，保持 peerId 与 HMAC 的绑定不变。 */
  secret?: string;
}): Promise<ShareCodeRequestResult> => {
  if (input.requestedCode && !isSixDigits(input.requestedCode)) {
    return { status: 'failed' };
  }

  const secret = input.secret && input.secret.length >= 16 ? input.secret : createShareSecret();
  const secretHash = await computeShareSecretHash(secret, input.peerId);

  const hooks = getAeroDropE2EHooks();
  if (hooks?.createShareCodeOverride) {
    const override = hooks.createShareCodeOverride({
      peerId: input.peerId,
      secretHash,
      code: input.requestedCode,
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

  // 登记没有超时的话，一次挂住的请求会让屏幕共享的初始化永远停在 await 上：单飞闸门
  // 不释放，后续每次重试都在闸门处直接放弃，界面永久停在「正在连接服务器」。
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    CONNECTION_TIMINGS.SHARE_CODE_REGISTER_TIMEOUT_MS
  );
  try {
    const response = await fetch('/api/share-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        peerId: input.peerId,
        secretHash,
        ...(input.requestedCode ? { code: input.requestedCode } : {}),
        ...(typeof input.ttlSeconds === 'number' ? { ttlSeconds: input.ttlSeconds } : {}),
      }),
      cache: 'no-store',
      signal: controller.signal,
    });

    if (response.status === 409) {
      return { status: 'taken' };
    }
    if (response.status === 429) {
      const retryAfter = Number.parseInt(response.headers.get('Retry-After') ?? '', 10);
      return {
        status: 'rate-limited',
        retryAfterMs: Number.isFinite(retryAfter) ? Math.max(1, retryAfter) * 1000 : undefined,
      };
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
    // 超时单独成一类：调用方据此判断「服务端没响应」，而不是把它当成一次普通抖动。
    return controller.signal.aborted ? { status: 'timeout' } : { status: 'failed' };
  } finally {
    clearTimeout(timeout);
  }
};

/**
 * 接收方：用 6 位口令兑换发送方的 peerId。
 */
/**
 * 发送方结束分享时注销口令。凭证不对/码已过期都当作「已失效」，不需要报错。
 */
export const revokeShareSession = async (input: {
  code: string;
  peerId: string;
  secret: string;
  /** >0 时服务端只登记待注销时间，窗口内可 resume（pagehide 用）。 */
  graceMs?: number;
}): Promise<boolean> => {
  if (!isSixDigits(input.code) || !input.peerId || !input.secret) {
    return false;
  }

  const secretHash = await computeShareSecretHash(input.secret, input.peerId);
  const hooks = getAeroDropE2EHooks();
  if (hooks?.revokeShareCodeOverride) {
    return await hooks.revokeShareCodeOverride({
      code: input.code,
      peerId: input.peerId,
      secretHash,
    });
  }
  const result = await revokeShareCode({
    code: input.code,
    peerId: input.peerId,
    secretHash,
    ...(input.graceMs && input.graceMs > 0 ? { graceMs: input.graceMs } : {}),
  });
  return result.status === 'ok' || result.status === 'not-found' || result.status === 'forbidden';
};

/** 取消 pagehide 登记的待注销；返回 false 表示窗口已过或码已不属于当前凭证。 */
export const resumeShareSession = async (input: {
  code: string;
  peerId: string;
  secret: string;
}): Promise<boolean> => {
  if (!isSixDigits(input.code) || !input.peerId || !input.secret) {
    return false;
  }

  const secretHash = await computeShareSecretHash(input.secret, input.peerId);
  const hooks = getAeroDropE2EHooks();
  if (hooks?.resumeShareCodeOverride) {
    return await hooks.resumeShareCodeOverride({
      code: input.code,
      peerId: input.peerId,
      secretHash,
    });
  }
  const result = await resumeShareCode({ code: input.code, peerId: input.peerId, secretHash });
  return result.status === 'ok';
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
 *
 * 必须区分「码不存在」和「查询本身失败（超时/限流/断网）」：调用方原来把两者都显示成
 * 「口令不存在或已过期」，弱网下用户会误以为码错了去重新要码。
 */
export const lookupSharePeerIdResult = async (code: string): Promise<ShareCodeLookupResult> => {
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
    const response = await fetch(`/api/share-code?code=${encodeURIComponent(code)}`, {
      cache: 'no-store',
      signal: controller.signal,
    });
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

/** 兼容旧调用方：查询失败（含超时/限流）一律返回 null。 */
export const lookupSharePeerId = async (code: string): Promise<string | null> => {
  const result = await lookupSharePeerIdResult(code);
  return result.status === 'ok' ? result.peerId : null;
};
