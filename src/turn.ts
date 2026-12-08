import {
  CF_TURN_CACHE_SAFETY_WINDOW_SECONDS,
  CF_TURN_FETCH_TIMEOUT_MS,
  DEFAULT_CF_TURN_TTL_SECONDS,
  ICE_LIMIT_DO_TIMEOUT_MS,
  MAX_CF_TURN_TTL_SECONDS,
  MIN_CF_TURN_TTL_SECONDS,
} from '../constants/signaling';
import { resolveIceTransportPolicyDecision } from '../services/iceConfigPolicy';
import {
  createIceConfigRateLimiter,
  getIceConfigRetryAfterSeconds,
} from '../services/iceConfigRateLimitPolicy';
import { isAllowedSameOriginRequest } from '../services/signaling/httpOriginPolicy';
import { assessNetworkRisk, type NetworkRiskReason } from '../services/signaling/networkRisk';
import { parsePositiveInt, resolveSignalingClientKey } from '../services/signaling/requestContext';
import {
  createSelfHostedTurnIceServer,
  hasTurnIceServers,
  selectReliableIceServers,
} from '../services/turnCredentials';
import { ICE_LIMIT_DO_URL, SIGNALING_DO_NAME, json, type Env } from './signalingHub';

type IceServerConfig = {
  urls: string | string[];
  username?: string;
  credential?: string;
};

type IceConfigPayload = {
  iceServers: IceServerConfig[];
  secure: boolean;
  iceCandidatePoolSize: number;
  iceTransportPolicy: 'all' | 'relay';
  hasTurn: boolean;
  relayRecommended?: boolean;
  relayReason?: 'isp' | 'score' | 'location' | 'network' | null;
};

type CloudflareTurnApiResponse = {
  iceServers?: IceServerConfig[];
};

const STUN_SERVERS: IceServerConfig[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

let cachedCfIceConfig: IceConfigPayload | null = null;
let cachedCfIceConfigExpiresAt = 0;
let inflightCfIceConfig: Promise<IceConfigPayload | null> | null = null;

// Per-isolate fallback budget for TURN credential issuance; see iceConfigRateLimitPolicy.
const iceConfigRateLimiter = createIceConfigRateLimiter();

const getCloudflareTurnTokenId = (env: Env): string =>
  env.CF_TURN_TOKEN_ID?.trim() || env.CF_TURN_KEY_ID?.trim() || '';

const getCloudflareTurnTtlSeconds = (env: Env): number => {
  const requestedTtl = parsePositiveInt(env.CF_TURN_TTL_SECONDS, DEFAULT_CF_TURN_TTL_SECONDS);
  return Math.min(MAX_CF_TURN_TTL_SECONDS, Math.max(MIN_CF_TURN_TTL_SECONDS, requestedTtl));
};

const rankIceUrl = (url: string): number => {
  const normalized = url.trim().toLowerCase();
  if (normalized.startsWith('turn:') && normalized.includes('transport=udp')) return 0;
  if (normalized.startsWith('turn:')) return 1;
  if (normalized.startsWith('turns:') && normalized.includes('transport=tcp')) return 3;
  if (normalized.startsWith('turns:')) return 4;
  if (normalized.startsWith('stun:')) return 5;
  return 6;
};

const normalizeIceServers = (iceServers: IceServerConfig[]): IceServerConfig[] =>
  iceServers.map((server) => {
    const urls = Array.isArray(server.urls) ? [...server.urls] : [server.urls];
    const orderedUrls = Array.from(new Set(urls)).sort((left, right) => rankIceUrl(left) - rankIceUrl(right));
    return {
      ...server,
      urls: Array.isArray(server.urls) ? orderedUrls : orderedUrls[0] || server.urls,
    };
  });

const createIceConfigPayload = (
  iceServers: IceServerConfig[],
  iceTransportPolicy: 'all' | 'relay' = 'all',
  relayReason: NetworkRiskReason = null,
  relayRecommended = iceTransportPolicy === 'relay',
): IceConfigPayload => ({
  iceServers: normalizeIceServers(iceServers),
  secure: true,
  iceCandidatePoolSize: 20,
  iceTransportPolicy,
  hasTurn: iceServers.some((server) => {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    return urls.some((url) => url.startsWith('turn:') || url.startsWith('turns:'));
  }),
  relayRecommended,
  relayReason,
});

const fetchCloudflareTurnIceConfig = async (env: Env): Promise<IceConfigPayload | null> => {
  const turnTokenId = getCloudflareTurnTokenId(env);
  const apiToken = env.CF_TURN_API_TOKEN?.trim();

  if (!turnTokenId || !apiToken) {
    return null;
  }

  const now = Date.now();
  if (cachedCfIceConfig && now < cachedCfIceConfigExpiresAt) {
    return cachedCfIceConfig;
  }

  if (inflightCfIceConfig) {
    return inflightCfIceConfig;
  }

  inflightCfIceConfig = (async () => {
    const ttlSeconds = getCloudflareTurnTtlSeconds(env);

    try {
      const response = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${turnTokenId}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ttl: ttlSeconds }),
          signal: AbortSignal.timeout(CF_TURN_FETCH_TIMEOUT_MS),
        },
      );

      if (!response.ok) {
        throw new Error(`Cloudflare TURN API returned ${response.status}`);
      }

      const data = (await response.json()) as CloudflareTurnApiResponse;
      if (!Array.isArray(data.iceServers) || data.iceServers.length === 0) {
        throw new Error('Cloudflare TURN API returned no iceServers');
      }

      const payload = createIceConfigPayload(data.iceServers);
      cachedCfIceConfig = payload;

      const cacheTtlSeconds = Math.max(
        30,
        Math.min(300, ttlSeconds - CF_TURN_CACHE_SAFETY_WINDOW_SECONDS),
      );
      cachedCfIceConfigExpiresAt = Date.now() + cacheTtlSeconds * 1000;
      return payload;
    } catch (error) {
      console.error('Failed to fetch Cloudflare TURN credentials', error);
      return null;
    }
  })().finally(() => {
    inflightCfIceConfig = null;
  });

  return inflightCfIceConfig;
};

const createSelfHostedTurnIceConfig = async (env: Env): Promise<IceConfigPayload | null> => {
  try {
    const turnServer = await createSelfHostedTurnIceServer(env);
    return turnServer ? createIceConfigPayload([...STUN_SERVERS, turnServer]) : null;
  } catch (error) {
    console.error(
      'Failed to generate self-hosted TURN credentials',
      error instanceof Error ? error.message : 'Unknown error',
    );
    return null;
  }
};

const iceConfigRateLimitedResponse = (retryAfterSeconds: number): Response =>
  json(
    { error: 'Too Many Requests' },
    {
      status: 429,
      headers: {
        'Cache-Control': 'no-store',
        'Retry-After': String(retryAfterSeconds),
      },
    },
  );

type IceConfigGlobalLimitOutcome =
  | { kind: 'allowed' }
  | { kind: 'limited'; retryAfterSeconds: number }
  | { kind: 'unavailable' };

/**
 * 全局限流计数放在单例 SignalingHub DO 里，跨 colo 共享；isolate 内的限流器只在
 * DO 不可用/超时时降级使用。传输失败一律当作 unavailable，不阻断正常用户。
 */
const consumeIceConfigGlobalLimit = async (
  env: Env,
  clientKey: string,
): Promise<IceConfigGlobalLimitOutcome> => {
  try {
    const stub = env.SIGNALING_HUB.get(env.SIGNALING_HUB.idFromName(SIGNALING_DO_NAME));
    const response = await stub.fetch(
      new Request(ICE_LIMIT_DO_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientKey }),
        signal: AbortSignal.timeout(ICE_LIMIT_DO_TIMEOUT_MS),
      }),
    );
    if (!response.ok) return { kind: 'unavailable' };

    const payload = (await response.json()) as { allowed?: unknown; retryAfterSeconds?: unknown };
    if (payload.allowed === true) return { kind: 'allowed' };
    if (payload.allowed === false) {
      const retryAfterSeconds =
        typeof payload.retryAfterSeconds === 'number' &&
        Number.isFinite(payload.retryAfterSeconds) &&
        payload.retryAfterSeconds > 0
          ? Math.ceil(payload.retryAfterSeconds)
          : 60;
      return { kind: 'limited', retryAfterSeconds };
    }

    return { kind: 'unavailable' };
  } catch {
    return { kind: 'unavailable' };
  }
};

export const handleIceConfig = async (request: Request, env: Env): Promise<Response> => {
  if (!isAllowedSameOriginRequest(request)) {
    return json(
      { error: 'Forbidden' },
      {
        status: 403,
        headers: {
          'Cache-Control': 'no-store',
        },
      },
    );
  }

  const clientKey = resolveSignalingClientKey(request.headers);
  const globalLimit = await consumeIceConfigGlobalLimit(env, clientKey);
  if (globalLimit.kind === 'limited') {
    return iceConfigRateLimitedResponse(globalLimit.retryAfterSeconds);
  }
  if (globalLimit.kind === 'unavailable') {
    // 降级：全局计数不可用时至少限制本 isolate 的用量（多实例下仍会放大）。
    const localLimit = iceConfigRateLimiter.consume(clientKey, Date.now());
    if (!localLimit.allowed) {
      return iceConfigRateLimitedResponse(getIceConfigRetryAfterSeconds(localLimit.retryAfterMs));
    }
  }

  const networkRisk = assessNetworkRisk(request);
  const [cloudflareIceConfig, selfHostedIceConfig] = await Promise.all([
    fetchCloudflareTurnIceConfig(env),
    createSelfHostedTurnIceConfig(env),
  ]);
  const reliableIceServers = selectReliableIceServers(
    [cloudflareIceConfig?.iceServers ?? [], selfHostedIceConfig?.iceServers ?? []],
    STUN_SERVERS,
  );
  const policyDecision = resolveIceTransportPolicyDecision({
    hasTurn: hasTurnIceServers(reliableIceServers),
    isRisk: networkRisk.isRisk,
    riskReason: networkRisk.reason,
  });
  const payload = createIceConfigPayload(
    reliableIceServers,
    policyDecision.iceTransportPolicy,
    policyDecision.relayReason,
    policyDecision.relayRecommended,
  );

  return json(payload, {
    headers: {
      'Cache-Control': 'no-store',
      Vary: 'Origin, Referer',
    },
  });
};
