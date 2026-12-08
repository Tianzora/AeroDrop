import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useReducedMotion } from 'motion/react';
import NumberFlow from '@number-flow/react';
import {
  AlertCircle,
  AlertTriangle,
  Clock,
  Eye,
  LogOut,
  MessageCircle,
  MonitorUp,
  Users,
  X,
} from 'lucide-react';
import * as Collapsible from '@radix-ui/react-collapsible';
import { ConfirmDialog } from './ConfirmDialog';
import { ChatPanel, type ChatPanelMessage } from './ChatPanel';
import { InteractionDrawer, resolveInteractionPanelLayout, useIsMobileInteractionViewport } from './InteractionDrawer';
import { RoomActionBar, ShareLinkCard } from './ShareStagePrimitives';
import { SharerStageView } from './SharerStageView';
import { ViewerStageView } from './ViewerStageView';
import type { RoomVoiceApi } from '../../services/voice/useRoomVoice';
import type { LocalProfile } from '../../services/profile/localProfile';
import type { DisplayProfile } from '../../services/screenShare/peerProfile';

/** 互动面板容器 id：「互动」按钮的 aria-controls、桌面浮层与窄屏抽屉共用。 */
const INTERACTION_PANEL_ID = 'aerodrop-interaction';

export type ScreenShareViewerConnectingStage =
  | 'fetching_ice'
  | 'connecting_signaling'
  | 'connecting_media'
  | 'waiting_stream'
  | '';

interface ScreenShareUIProps {
  interactionPanelMode?: 'floating' | 'inline';
  isSharing: boolean;
  isViewing: boolean;
  isConnecting: boolean;
  viewerConnectingStage: ScreenShareViewerConnectingStage;
  error: string | null;
  targetSharerId: string | null;
  cancelConnecting: () => void;
  retryConnection: () => void;
  dismissConnectionError: () => void;
  /** 只收起通用错误条：不动会话/观众状态。 */
  dismissError: () => void;
  viewerVideoRef: (video: HTMLVideoElement | null) => void;
  needsPlayClick: boolean;
  onViewerPlayClick: () => void;
  stopViewing: () => void;
  /** 共享端停止共享后房间与聊天仍保留：给共享端显示占位与「开始共享」。 */
  roomRetained?: boolean;
  /** 共享端已停止发送画面（房间还在）；画面区显示「共享已暂停」占位。 */
  sharePaused?: boolean;
  /** 共享端占位态主按钮：复用现有 startScreenShare。 */
  onResumeShare?: () => void;
  /** 观看端画面暂停（分享方停共享或本端停止观看），独立于 isConnecting。 */
  viewerSharePaused?: boolean;
  /** 观看端正在同一容器内自动重连画面（无按钮，仅状态提示）。 */
  viewerReconnecting?: boolean;
  /** 观看端已进房，但房主还没开始共享：保留 16:9 舞台并提示等待。 */
  viewerWaitingForShare?: boolean;
  /** 房间级共享槽当前 active 的 peerId；null = 空闲。 */
  shareSlotActiveId?: string | null;
  /** 本端 peerId：判断当前 active 是否是自己。 */
  localPeerId?: string | null;
  /** 房间内其它成员身份（昵称+头像），键为真实 peerId。 */
  peerProfiles?: Record<string, DisplayProfile>;
  /** 本机身份（昵称+头像），用于聊天/语音里显示自己。 */
  localProfile?: LocalProfile;
  /** 观看端在「他人共享中」发起顶替（UI 已做二次确认）。 */
  onTakeoverShare?: () => void;
  /** 房间语音 API：与聊天同卡，语音页接真实麦克风控件。 */
  voice?: RoomVoiceApi;
  /** 房间聊天浮层的展示状态与回调，由 ScreenShare 提供。 */
  chat: {
    role: 'sender' | 'viewer';
    open: boolean;
    connected: boolean;
    messages: ChatPanelMessage[];
    onToggle: () => void;
    onClose: () => void;
    onSend: (text: string) => void;
  };
  qualityLabels: Record<'high' | 'medium' | 'low', string>;
  remoteQuality: 'high' | 'medium' | 'low';
  shareLink: string | null;
  copyShareLink: () => void;
  copied: boolean;
  isPeerReady: boolean;
  /** 绿色「正在共享」的唯一条件：已登记且信令健康。 */
  isShareLive: boolean;
  /** 房号续期连续失败：画面照常，但链接快到期了，不能再显示「一切正常」。 */
  shareRoomRenewalWarning: boolean;
  /** 房号已过期：链接作废，不能再显示成可用链接，也不能配绿色 LIVE。 */
  shareRoomExpired: boolean;
  /** 是否曾经连上过信令：区分「首连中」与「连上又断」，文案不同。 */
  hasBeenReady: boolean;
  /** hadShareLink=false：这次共享从来没生成过链接（房号登记被拒/超时），不能说「链接已失效」。 */
  sharerFailure: { reason: 'signaling_failed'; message: string; hadShareLink: boolean } | null;
  dismissSharerFailure: () => void;
  /** 限流冷却剩余秒数；null = 没有冷却。有值时不能重新登记房号，按钮要禁用并显示倒计时。 */
  shareRoomRetrySeconds: number | null;
  /** 观众建连被限流后的冷却剩余秒数；null = 没有冷却。有值时禁用「重试连接」并显示倒计时。 */
  viewerRetrySeconds: number | null;
  recommendedViewerCount: number;
  maxViewerCount: number;
  viewerCount: number;
  qualityLevel: 'high' | 'medium' | 'low';
  sharerVideoRef: React.RefObject<HTMLVideoElement | null>;
  changeScreenSource: () => void;
  startScreenShare: () => void;
  stopScreenShare: () => void;
  /** 房主结束整个房间：closeRoom 全断（销毁 peer、撤销房号、清聊天），与停止共享（保留房间）语义分开。 */
  onEndRoom: () => void;
  /** 当前成员是否为房主；只有房主能结束房间，普通成员离开不撤销房间。 */
  isRoomHost?: boolean;
  /** 普通成员离开房间：保留房号、聊天与语音。 */
  onLeaveRoom?: () => void;
}

/**
 * 房内共享界面状态是纯函数：把「谁在共享、我现在是什么视角、聊天入口是否可见」
 * 这些判定从组件 render 里抽出来，既方便单测覆盖组合矩阵，也避免每个分支各写一遍。
 */
export function isShareLinkUsable(isShareLive: boolean, shareRoomExpired: boolean): boolean {
  return isShareLive && !shareRoomExpired;
}

export function isSlotActiveForOther(
  shareSlotActiveId: string | null | undefined,
  localPeerId: string | null | undefined,
): boolean {
  return Boolean(shareSlotActiveId && localPeerId && shareSlotActiveId !== localPeerId);
}

export function deriveIsViewerSession(input: {
  isViewing: boolean;
  targetSharerId: string | null;
  viewerSharePaused: boolean;
  slotActiveIsOther: boolean;
}): boolean {
  return (
    input.isViewing ||
    Boolean(input.targetSharerId) ||
    input.viewerSharePaused ||
    input.slotActiveIsOther
  );
}

export function deriveIsInRoomShell(input: {
  isSharing: boolean;
  isViewerSession: boolean;
  roomRetained: boolean;
  sharePaused: boolean;
}): boolean {
  return input.isSharing || input.isViewerSession || input.roomRetained || input.sharePaused;
}

export function deriveIsShareSlotIdle(input: {
  inRoomShell: boolean;
  isSharing: boolean;
  isViewing: boolean;
  isConnecting: boolean;
  viewerSharePaused: boolean;
  slotActiveIsOther: boolean;
}): boolean {
  return (
    input.inRoomShell &&
    !input.isSharing &&
    !input.isViewing &&
    !input.isConnecting &&
    !input.viewerSharePaused &&
    !input.slotActiveIsOther
  );
}

export function indexViewerStage(
  stage: ScreenShareViewerConnectingStage,
  steps: readonly ScreenShareViewerConnectingStage[],
): number {
  return stage ? steps.indexOf(stage) : -1;
}

export const ScreenShareUI: React.FC<ScreenShareUIProps> = ({
  interactionPanelMode = 'floating',
  isSharing,
  isViewing,
  isConnecting,
  viewerConnectingStage,
  error,
  targetSharerId,
  cancelConnecting,
  retryConnection,
  dismissConnectionError,
  dismissError,
  viewerVideoRef,
  needsPlayClick,
  onViewerPlayClick,
  roomRetained = false,
  sharePaused = false,
  onResumeShare,
  viewerSharePaused = false,
  viewerReconnecting = false,
  viewerWaitingForShare = false,
  shareSlotActiveId = null,
  localPeerId = null,
  peerProfiles,
  localProfile,
  onTakeoverShare,
  voice,
  chat,
  qualityLabels,
  remoteQuality,
  shareLink,
  copyShareLink,
  copied,
  isShareLive,
  shareRoomRenewalWarning,
  shareRoomExpired,
  hasBeenReady,
  sharerFailure,
  dismissSharerFailure,
  shareRoomRetrySeconds,
  viewerRetrySeconds,
  viewerCount,
  qualityLevel,
  sharerVideoRef,
  changeScreenSource,
  startScreenShare,
  stopScreenShare,
  onEndRoom,
  isRoomHost = false,
  onLeaveRoom,
}) => {
  const linkUsable = isShareLinkUsable(isShareLive, shareRoomExpired);
  const leaveLabel = isRoomHost ? '结束房间' : '离开房间';
  const slotActiveIsOther = isSlotActiveForOther(shareSlotActiveId, localPeerId);
  const isViewerSession = deriveIsViewerSession({
    isViewing,
    targetSharerId,
    viewerSharePaused,
    slotActiveIsOther,
  });
  const inRoomShell = deriveIsInRoomShell({
    isSharing,
    isViewerSession,
    roomRetained,
    sharePaused,
  });
  const viewerConnectionError = Boolean(error && targetSharerId && !isConnecting && !isViewing && !isSharing);
  const slotIdle =
    !isViewerSession &&
    deriveIsShareSlotIdle({
      inRoomShell,
      isSharing,
      isViewing,
      isConnecting,
      viewerSharePaused,
      slotActiveIsOther,
    });
  const reduceMotion = useReducedMotion();

  const [shareStartedAt, setShareStartedAt] = useState<number | null>(null);
  const [shareElapsed, setShareElapsed] = useState(0);
  const [pipSupported, setPipSupported] = useState(false);
  const [showEndConfirm, setShowEndConfirm] = useState(false);
  const [showTakeoverConfirm, setShowTakeoverConfirm] = useState(false);
  const [interactionOpen, setInteractionOpen] = useState(false);

  useEffect(() => {
    setPipSupported(document.pictureInPictureEnabled === true);
  }, []);

  useEffect(() => {
    if (!isSharing) {
      setShareStartedAt(null);
      setShareElapsed(0);
      return;
    }
    setShareStartedAt((previous) => previous ?? Date.now());
  }, [isSharing]);

  useEffect(() => {
    if (!isSharing || shareStartedAt === null) return;
    const tick = () => setShareElapsed(Math.max(0, Math.floor((Date.now() - shareStartedAt) / 1000)));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [isSharing, shareStartedAt]);

  const shareClock = `${String(Math.floor(shareElapsed / 60)).padStart(2, '0')}:${String(shareElapsed % 60).padStart(2, '0')}`;
  const viewerStageSteps = ['fetching_ice', 'connecting_signaling', 'connecting_media', 'waiting_stream'] as const;
  const viewerStageIndex = indexViewerStage(viewerConnectingStage, viewerStageSteps);

  const showInteractionPanel = inRoomShell && interactionOpen;
  const interactionTriggerRef = useRef<HTMLButtonElement | null>(null);
  const isMobileInteractionViewport = useIsMobileInteractionViewport();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [sidePanelRect, setSidePanelRect] = useState<{ top: number; left: number; height: number; width: number } | null>(null);

  const measureSidePanel = useCallback(() => {
    const el = cardRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const left = r.right + 16;
    const width = Math.min(336, window.innerWidth - left - 24);
    if (window.innerWidth <= 1260 || width < 300) {
      setSidePanelRect(null);
      return;
    }
    setSidePanelRect({ top: r.top, left, height: r.height, width });
  }, []);

  useLayoutEffect(() => {
    if (!showInteractionPanel) {
      setSidePanelRect(null);
      return;
    }
    measureSidePanel();
    const ro = new ResizeObserver(measureSidePanel);
    if (cardRef.current) ro.observe(cardRef.current);
    window.addEventListener('resize', measureSidePanel);
    window.addEventListener('scroll', measureSidePanel, true);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measureSidePanel);
      window.removeEventListener('scroll', measureSidePanel, true);
    };
  }, [showInteractionPanel, measureSidePanel]);

  const interactionPanelLayout = resolveInteractionPanelLayout(
    interactionPanelMode,
    isMobileInteractionViewport,
    sidePanelRect !== null,
  );

  const handleInteractionOpenChange = useCallback(
    (open: boolean) => {
      if (open) {
        measureSidePanel();
      } else {
        setSidePanelRect(null);
      }
      setInteractionOpen(open);
    },
    [measureSidePanel],
  );

  const shareLinkToApps = useCallback(() => {
    if (!shareLink) return;
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      navigator.share({ title: 'AeroDrop 屏幕共享', url: shareLink }).catch(() => {});
      return;
    }
    copyShareLink();
  }, [shareLink, copyShareLink]);

  const renderChatPanel = (chrome: 'card' | 'bare') => (
    <ChatPanel
      role={chat.role}
      connected={chat.connected}
      messages={chat.messages}
      onSend={chat.onSend}
      connectingHint={chat.role === 'viewer' ? '共享已结束，聊天连接建立中' : '等待观众加入聊天'}
      localPeerId={localPeerId}
      localProfile={localProfile}
      peerProfiles={peerProfiles}
      voice={voice}
      chrome={chrome}
    />
  );
  const chatPanelEl = renderChatPanel('card');

  const showShareMeta = isSharing || sharePaused;
  const shareStateLabel = isSharing
    ? linkUsable
      ? '正在共享'
      : shareRoomExpired
        ? '链接已失效'
        : hasBeenReady
          ? '正在重连服务器...'
          : '正在连接服务器...'
    : sharePaused
      ? '共享已暂停'
      : '';
  const shareIconTone =
    isSharing && linkUsable
      ? 'bg-emerald-50 text-emerald-600'
      : isSharing || sharePaused
        ? 'bg-amber-50 text-amber-600'
        : 'bg-brand-50 text-brand-600';
  const headerSubtitle = viewerConnectionError
    ? '暂时无法观看对方的屏幕'
    : viewerWaitingForShare
      ? '已进入房间，等待对方开始共享'
      : viewerSharePaused
        ? '屏幕共享已停止，房间仍保留'
        : isViewerSession
          ? '正在观看对方的屏幕'
          : inRoomShell
            ? '与房间内的设备实时共享'
            : '与其他设备实时共享您的屏幕内容';

  const shareLinkCard = (
    <ShareLinkCard
      shareLink={shareLink}
      isViewerSession={isViewerSession}
      linkUsable={linkUsable}
      copied={copied}
      copyShareLink={copyShareLink}
      shareLinkToApps={shareLinkToApps}
      showShareMeta={showShareMeta}
      viewerWaitingForShare={viewerWaitingForShare}
      viewerSharePaused={viewerSharePaused}
      shareRoomExpired={shareRoomExpired}
      isShareLive={isShareLive}
      hasBeenReady={hasBeenReady}
      shareRoomRenewalWarning={shareRoomRenewalWarning}
      shareRoomRetrySeconds={shareRoomRetrySeconds}
      startScreenShare={startScreenShare}
    />
  );

  const openEndConfirm = useCallback(() => setShowEndConfirm(true), []);

  return (
    <div className="w-full mx-auto">
      <Collapsible.Root open={showInteractionPanel} onOpenChange={handleInteractionOpenChange} asChild>
        <div className="mx-auto flex w-full flex-col items-center gap-4">
          <div
            ref={cardRef}
            className="w-full max-w-xl min-w-0 shrink-0 flex flex-col bg-white rounded-card shadow-[0_8px_24px_rgba(15,23,42,0.06)] border border-slate-100 transition-colors motion-base animate-slide-up p-5 sm:p-6 min-h-0 sm:min-h-[560px]"
          >
            <div
              className={
                inRoomShell
                  ? 'relative mb-6 flex min-h-12 items-center justify-between gap-3 text-left'
                  : 'relative mb-5 text-center'
              }
            >
              {inRoomShell ? (
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <span
                    className={'flex h-9 w-9 shrink-0 items-center justify-center rounded-control ' + shareIconTone}
                    aria-hidden="true"
                  >
                    {isViewerSession ? <Eye size={17} /> : <MonitorUp size={17} />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <h2 className="truncate text-[15px] font-semibold leading-tight text-slate-800">
                      {isViewerSession ? '观看屏幕' : isConnecting ? '正在连接...' : '屏幕共享'}
                    </h2>
                    {showShareMeta ? (
                      <div className="mt-1 flex min-w-0 items-center gap-2 text-[11.5px] font-medium text-slate-500">
                        <span
                          role="status"
                          aria-live="polite"
                          className={
                            'inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] font-semibold ' +
                            (isSharing && linkUsable ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700')
                          }
                        >
                          <span className="relative inline-flex h-1.5 w-1.5 items-center justify-center" aria-hidden="true">
                            {isSharing && linkUsable && !reduceMotion && (
                              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                            )}
                            <span
                              className={
                                'relative inline-flex h-1.5 w-1.5 rounded-full ' +
                                (isSharing && linkUsable ? 'bg-emerald-500' : 'bg-amber-500')
                              }
                            />
                          </span>
                          {shareStateLabel}
                        </span>
                        <span className="inline-flex min-w-0 items-center gap-1 truncate">
                          <Users size={12} className="shrink-0 text-slate-400" aria-hidden="true" />
                          {viewerCount > 0 ? (
                            <>
                              <span className="sr-only">{viewerCount} 位观众正在观看</span>
                              <span aria-hidden="true" className="inline-flex items-center gap-1">
                                <NumberFlow value={viewerCount} className="inline-block tabular-nums" respectMotionPreference />
                                <span>位观众正在观看</span>
                              </span>
                            </>
                          ) : (
                            '等待观众加入'
                          )}
                        </span>
                        <span className="hidden shrink-0 items-center gap-1 tabular-nums sm:inline-flex">
                          <Clock size={12} className="text-slate-400" aria-hidden="true" />
                          <span aria-hidden="true" className="inline-flex items-center gap-0.5">
                            <span>已共享</span>
                            <span className="inline-flex items-center">
                              <NumberFlow
                                value={Math.floor(shareElapsed / 60)}
                                format={{ minimumIntegerDigits: 2, useGrouping: false }}
                                className="inline-block tabular-nums"
                                respectMotionPreference
                              />
                              <span>:</span>
                              <NumberFlow
                                value={shareElapsed % 60}
                                format={{ minimumIntegerDigits: 2, useGrouping: false }}
                                className="inline-block tabular-nums"
                                respectMotionPreference
                              />
                            </span>
                          </span>
                          <span className="sr-only">已共享 {shareClock}</span>
                        </span>
                      </div>
                    ) : (
                      <p className="mt-0.5 truncate text-[12px] leading-5 text-slate-500">{headerSubtitle}</p>
                    )}
                  </div>
                </div>
              ) : (
                <div>
                  <h2 className="text-[20px] font-semibold leading-tight text-slate-800">
                    {isViewerSession ? '观看屏幕' : isConnecting ? '正在连接...' : '屏幕共享'}
                  </h2>
                  <p className="mt-2 text-[13px] text-slate-500">{headerSubtitle}</p>
                </div>
              )}
              {inRoomShell && (
                <Collapsible.Trigger
                  ref={interactionTriggerRef}
                  type="button"
                  aria-controls={INTERACTION_PANEL_ID}
                  className={`inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full border px-3 text-[12.5px] font-medium transition-colors motion-fast focus-visible:outline-none focus-visible:ring-2 ${
                    interactionOpen
                      ? 'border-brand-200 bg-brand-50 text-brand-600 hover:bg-brand-100 focus-visible:ring-brand-300'
                      : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50 focus-visible:ring-slate-300'
                  }`}
                >
                  <MessageCircle size={15} />
                  互动
                  <span className="sr-only">{interactionOpen ? '收起互动' : '展开互动'}</span>
                </Collapsible.Trigger>
              )}
            </div>

            {inRoomShell &&
              !viewerConnectionError &&
              !isSharing &&
              !sharePaused &&
              !isViewing &&
              !viewerSharePaused &&
              !viewerWaitingForShare &&
              !slotIdle &&
              shareLinkCard}

            {error && !(targetSharerId && !isConnecting && !isViewing && !isSharing) && (
              <div
                role="alert"
                aria-live="assertive"
                className="mb-6 p-4 bg-red-50 border border-red-200 rounded-card flex items-center gap-3"
              >
                <AlertCircle size={20} className="text-red-500 flex-shrink-0" />
                <span className="min-w-0 flex-1 text-sm break-words text-red-700">{error}</span>
                <button
                  onClick={dismissError}
                  className="inline-flex min-w-8 min-h-8 shrink-0 items-center justify-center rounded-control text-red-500 transition-colors hover:bg-red-100"
                  aria-label="关闭提示"
                >
                  <X size={16} />
                </button>
              </div>
            )}

            <ViewerStageView
              isConnecting={isConnecting}
              viewerConnectingStage={viewerConnectingStage}
              viewerStageSteps={viewerStageSteps}
              viewerStageIndex={viewerStageIndex}
              cancelConnecting={cancelConnecting}
              viewerConnectionError={viewerConnectionError}
              error={error}
              roomRetained={roomRetained}
              retryConnection={retryConnection}
              dismissConnectionError={dismissConnectionError}
              viewerRetrySeconds={viewerRetrySeconds}
              viewerSharePaused={viewerSharePaused}
              viewerReconnecting={viewerReconnecting}
              viewerWaitingForShare={viewerWaitingForShare}
              isViewing={isViewing}
              slotActiveIsOther={slotActiveIsOther}
              reduceMotion={reduceMotion}
              pipSupported={pipSupported}
              qualityLabels={qualityLabels}
              remoteQuality={remoteQuality}
              viewerVideoRef={viewerVideoRef}
              needsPlayClick={needsPlayClick}
              onViewerPlayClick={onViewerPlayClick}
              leaveLabel={leaveLabel}
              startScreenShare={startScreenShare}
              onOpenEndConfirm={openEndConfirm}
              shareLinkCard={shareLinkCard}
            />

            {slotActiveIsOther && (
              <RoomActionBar
                items={[
                  {
                    id: 'takeover',
                    label: '顶替共享',
                    icon: <MonitorUp size={16} />,
                    onClick: () => setShowTakeoverConfirm(true),
                    tone: 'warn',
                    active: true,
                  },
                  {
                    id: 'leave',
                    label: leaveLabel,
                    icon: <LogOut size={16} />,
                    onClick: openEndConfirm,
                    tone: 'danger',
                  },
                ]}
              />
            )}

            {!isViewing && !isConnecting && (
              <SharerStageView
                sharerFailure={sharerFailure}
                dismissSharerFailure={dismissSharerFailure}
                shareRoomRetrySeconds={shareRoomRetrySeconds}
                isSharing={isSharing}
                sharePaused={sharePaused}
                linkUsable={linkUsable}
                reduceMotion={reduceMotion}
                pipSupported={pipSupported}
                viewerCount={viewerCount}
                qualityLabels={qualityLabels}
                qualityLevel={qualityLevel}
                sharerVideoRef={sharerVideoRef}
                slotIdle={slotIdle}
                viewerConnectionError={viewerConnectionError}
                viewerWaitingForShare={viewerWaitingForShare}
                viewerSharePaused={viewerSharePaused}
                slotActiveIsOther={slotActiveIsOther}
                targetSharerId={targetSharerId}
                roomRetained={roomRetained}
                inRoomShell={inRoomShell}
                leaveLabel={leaveLabel}
                changeScreenSource={changeScreenSource}
                startScreenShare={startScreenShare}
                stopScreenShare={stopScreenShare}
                onResumeShare={onResumeShare}
                onOpenEndConfirm={openEndConfirm}
                shareLinkCard={shareLinkCard}
              />
            )}
          </div>

          {inRoomShell &&
            interactionPanelLayout === 'floating' &&
            sidePanelRect &&
            typeof document !== 'undefined' &&
            createPortal(
              <Collapsible.Content
                id={INTERACTION_PANEL_ID}
                className="fixed z-40 flex min-h-0 flex-col"
                style={{
                  top: sidePanelRect.top,
                  left: sidePanelRect.left,
                  height: sidePanelRect.height,
                  width: sidePanelRect.width,
                }}
              >
                {chatPanelEl}
              </Collapsible.Content>,
              document.body,
            )}
          {inRoomShell && interactionPanelLayout === 'inline' && (
            <Collapsible.Content id={INTERACTION_PANEL_ID} className="flex min-h-0 w-full max-w-xl min-w-0 flex-col">
              {chatPanelEl}
            </Collapsible.Content>
          )}
          {inRoomShell && interactionPanelLayout === 'drawer' && (
            <InteractionDrawer
              open={showInteractionPanel}
              onOpenChange={handleInteractionOpenChange}
              id={INTERACTION_PANEL_ID}
              returnFocusRef={interactionTriggerRef}
            >
              {renderChatPanel('bare')}
            </InteractionDrawer>
          )}
        </div>
      </Collapsible.Root>

      <ConfirmDialog
        open={showTakeoverConfirm}
        onClose={() => setShowTakeoverConfirm(false)}
        onConfirm={() => {
          setShowTakeoverConfirm(false);
          onTakeoverShare?.();
        }}
        tone="warn"
        icon={<MonitorUp size={20} />}
        title="接替对方的共享？"
        description="确认后，对方会立即停止共享并转为观看；聊天和语音不会中断。"
        confirmLabel="确认接替"
      />

      <ConfirmDialog
        open={showEndConfirm}
        onClose={() => setShowEndConfirm(false)}
        onConfirm={() => {
          setShowEndConfirm(false);
          (isRoomHost ? onEndRoom : onLeaveRoom)?.();
        }}
        tone="danger"
        icon={<AlertTriangle size={20} />}
        title={`${leaveLabel}？`}
        description={
          isRoomHost
            ? '所有成员会立即断开，房号作废，当前聊天记录也会清空。只想停画面请用「停止共享」，房间与聊天会保留。'
            : '你将从房间断开；房间、聊天和语音对其他成员继续保留。'
        }
        confirmLabel={leaveLabel}
      />
    </div>
  );
};
