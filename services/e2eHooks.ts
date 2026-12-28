import type { IceConfigResult } from './stunService';

export interface AeroDropPeerRuntimeModuleLike {
  default: new (...args: any[]) => unknown;
}

export interface AeroDropShareCodeOverride {
  code: string;
  expiresAt: number;
}

export interface AeroDropE2EHooks {
  getIceConfigOverride?: () => IceConfigResult;
  createPeerRuntimeModule?: () => Promise<AeroDropPeerRuntimeModuleLike> | AeroDropPeerRuntimeModuleLike;
  // 口令服务需要 Worker；E2E 在 vite preview 下没有 Worker，用这两个钩子替代。
  // 创建口令现在要先拿到会话 proof：preview 下无信令，用该钩子注入固定 proof。
  createSessionProofOverride?: (input: {
    peerId: string;
    sessionSecretHash?: string;
  }) => string | null;
  createShareCodeOverride?: (input: {
    peerId: string;
    secretHash: string;
    code?: string;
    sessionProof?: string;
  }) => AeroDropShareCodeOverride | null;
  resolveShareCodeOverride?: (code: string) => { peerId: string; expiresAt: number } | null;
  // 演示模式：口令作废/恢复也必须可注入，否则会退回 shareCodeSession 的真实 fetch。
  revokeShareCodeOverride?: (input: {
    code: string;
    peerId: string;
    secretHash: string;
  }) => boolean | Promise<boolean>;
  resumeShareCodeOverride?: (input: {
    code: string;
    peerId: string;
    secretHash: string;
  }) => boolean | Promise<boolean>;
}

export const getAeroDropE2EHooks = (): AeroDropE2EHooks | null => {
  // Test-only entry point: `preview:e2e` builds with `--mode e2e`, while production
  // bundles report MODE=production, so these hooks stay unreachable there and the
  // `__AERODROP_E2E__` global cannot swap the peer runtime or the ICE config.
  const mode = import.meta.env?.MODE;
  // e2e（preview:e2e）与 demo（演示调试台）两条构建都可注入；生产构建 MODE=production 永远拿不到。
  if (mode !== 'e2e' && mode !== 'demo') {
    return null;
  }

  if (typeof window === 'undefined') {
    return null;
  }

  const w = window as Window & {
    __AERODROP_E2E__?: AeroDropE2EHooks;
    __AERODROP_DEMO__?: AeroDropE2EHooks;
  };
  return w.__AERODROP_E2E__ ?? w.__AERODROP_DEMO__ ?? null;
};
