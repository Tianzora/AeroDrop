import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion, type Transition } from 'motion/react';
import NumberFlow from '@number-flow/react';
import { Monitor, AppWindow, PanelsTopLeft, StopCircle, Play, Volume1, AlertCircle, Copy, Check, Share2, Link2, Eye, Loader2, RefreshCw, X, MonitorUp, Maximize, Minimize, Volume2, VolumeX, PictureInPicture, AlertTriangle, LogOut, MessageCircle, MonitorOff, UserPlus, Users, Clock } from 'lucide-react';
import * as Slider from '@radix-ui/react-slider';
import * as Collapsible from '@radix-ui/react-collapsible';
import { toast } from 'sonner';
import { ConfirmDialog } from './ConfirmDialog';
import { ChatPanel, type ChatPanelMessage } from './ChatPanel';
import { InteractionDrawer, resolveInteractionPanelLayout, useIsMobileInteractionViewport } from './InteractionDrawer';
import type { RoomVoiceApi } from '../../services/voice/useRoomVoice';
import type { LocalProfile } from '../../services/profile/localProfile';
import type { DisplayProfile } from '../../services/screenShare/peerProfile';

/** 互动面板容器 id：「互动」按钮的 aria-controls、桌面浮层与窄屏抽屉共用。 */
const INTERACTION_PANEL_ID = 'aerodrop-interaction';

const SHARE_MODES = ['整个屏幕', '单个窗口', '浏览器标签'] as const;

const SHARE_MODE_ICONS = [Monitor, AppWindow, PanelsTopLeft];

/** 只是说明支持哪些共享源，不是可选按钮：用无边框的窄标签，避免像可点击的 pill。 */
const ShareModePills: React.FC<{ onDark?: boolean; inset?: boolean }> = ({ onDark, inset }) => (
  <div className={(inset ? 'mt-0 ' : 'mt-3 ') + 'flex flex-wrap items-center justify-center gap-x-3 gap-y-1.5 text-[12px] ' + (onDark ? 'text-white/60' : 'text-slate-500')}>
    {SHARE_MODES.map((mode, index) => {
      const ModeIcon = SHARE_MODE_ICONS[index];
      return (
        <span key={mode} className="inline-flex items-center gap-1">
          <ModeIcon size={14} className={onDark ? 'text-white/40' : 'text-slate-400'} aria-hidden="true" />
          {mode}
        </span>
      );
    })}
  </div>
);

/** 16:9 视频舞台的窗口化骨架：等待共享 / 共享暂停时用同一套画布尺寸与 16px 圆角。 */
const WindowStageSkeleton: React.FC<{ label?: string; showControls?: boolean; showBody?: boolean }> = ({ label, showControls = true, showBody = true }) => (
  <>
    <div
      aria-hidden="true"
      className="absolute inset-0 rounded-[16px] bg-slate-900"
    />
    <div
      aria-hidden="true"
      className="absolute left-[9%] top-[13%] h-[64%] w-[82%] overflow-hidden rounded-[10px] border border-white/10 bg-white/[0.055] shadow-[0_24px_48px_-26px_rgba(0,0,0,0.85)]"
    >
      <div className="flex h-[22px] items-center gap-[5px] border-b border-white/[0.07] bg-white/[0.055] px-2.5">
        <span className="h-[7px] w-[7px] rounded-full bg-white/15" />
        <span className="h-[7px] w-[7px] rounded-full bg-white/15" />
        <span className="h-[7px] w-[7px] rounded-full bg-white/15" />
      </div>
      {showBody && (
        <div className="absolute inset-x-0 bottom-0 top-[22px] flex flex-col gap-2 px-4 pt-[13px]">
          <span className="h-2 w-4/5 rounded-[4px] bg-white/10" />
          <span className="h-2 w-1/2 rounded-[4px] bg-white/10" />
          <span className="h-2 w-[35%] rounded-[4px] bg-white/10" />
          <div className="mt-auto flex gap-2 pb-3">
            <span className="h-[30px] flex-1 rounded-[8px] border border-white/[0.06] bg-white/[0.06]" />
            <span className="h-[30px] flex-1 rounded-[8px] border border-white/[0.06] bg-white/[0.06]" />
            <span className="h-[30px] flex-1 rounded-[8px] border border-white/[0.06] bg-white/[0.06]" />
          </div>
        </div>
      )}
    </div>
    {showControls && (
      <div
        aria-hidden="true"
        className="absolute bottom-[58px] left-1/2 flex -translate-x-1/2 gap-2 rounded-[14px] border border-white/[0.09] bg-white/[0.09] px-[9px] py-1.5"
      >
        {Array.from({ length: 5 }).map((_, index) => (
          <span key={index} className="h-[18px] w-[18px] rounded-[6px] bg-white/[0.18]" />
        ))}
      </div>
    )}
    {label ? (
      <span className="absolute bottom-3 left-3 rounded-full bg-black/40 px-2.5 py-1 text-[11px] font-semibold text-white/80">
        {label}
      </span>
    ) : null}
  </>
);

/**
 * 房内「胶囊操作条」：一排各自独立的胶囊按钮，没有凹槽轨道和轨道里的滑块；
 * 主操作就是实心或描边的胶囊本身，次要操作是纯文字胶囊、悬停才浮出淡底。
 * 增删按钮时其余按钮用 layout 弹簧分/合，新按钮从 opacity 0、scale 0.88、x -6 弹入、离开同值淡出；
 * 整条在按钮集合变化时先轻收一下（scale 0.995、约 180ms）再回弹，文案切换在同一颗按钮内 0.14s 快换。
 * 弹簧取 SwiftUI .spring(response: 0.3, dampingFraction: 0.6) 的等价刚度/阻尼
 * （stiffness=(2π/0.3)²≈438，damping=2·0.6·√438≈25）：收得住、只轻微过冲，即苹果的果冻手感。
 */
const ROOM_ACTION_SPRING: Transition = { type: 'spring', stiffness: 438, damping: 25, mass: 1 };

type RoomActionTone = 'neutral' | 'brand' | 'danger' | 'warn';

interface RoomActionItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
  tone?: RoomActionTone;
  /** 是否为主操作（实心/描边胶囊）；同一条内只允许一项为 true。 */
  active?: boolean;
}

/** 主操作：实心或描边胶囊本身，不再有凹槽轨道与轨道里的「滑块」。 */
const ROOM_ACTION_ACTIVE: Record<RoomActionTone, string> = {
  neutral: 'bg-white text-slate-900 ring-1 ring-slate-300 shadow-sm hover:bg-slate-50',
  brand: 'bg-brand-600 text-white shadow-sm shadow-brand-600/25 hover:bg-brand-700',
  danger: 'bg-red-50 text-red-700 ring-1 ring-red-200 hover:bg-red-100',
  warn: 'bg-amber-50 text-amber-800 ring-1 ring-amber-200 hover:bg-amber-100',
};

/** 次要操作：纯文字胶囊，悬停才浮出淡底。 */
const ROOM_ACTION_IDLE: Record<RoomActionTone, string> = {
  neutral: 'text-slate-500 hover:bg-slate-100 hover:text-slate-700',
  brand: 'text-slate-500 hover:bg-slate-100 hover:text-slate-700',
  danger: 'text-red-600 hover:bg-red-50',
  warn: 'text-amber-700 hover:bg-amber-50',
};

const RoomActionBar: React.FC<{
  items: Array<RoomActionItem | null | false | undefined>;
  label?: string;
}> = ({ items, label = '房间操作' }) => {
  const reduceMotion = useReducedMotion();
  const visible = items.filter((item): item is RoomActionItem => Boolean(item));
  // 分/合时整条轻轻收一下再弹回：苹果那种「果冻」的体感，不参与任何尺寸测量。
  const layoutKey = visible.map((item) => item.id).join('|');
  const [squash, setSquash] = useState(false);
  useEffect(() => {
    if (reduceMotion) return;
    setSquash(true);
    const timer = window.setTimeout(() => setSquash(false), 180);
    return () => window.clearTimeout(timer);
  }, [layoutKey, reduceMotion]);
  const spring: Transition = reduceMotion ? { duration: 0 } : ROOM_ACTION_SPRING;

  return (
    <motion.div
      role="group"
      aria-label={label}
      animate={{ scale: squash ? 0.995 : 1 }}
      transition={spring}
      className="mt-auto flex items-center gap-1.5"
    >
      <AnimatePresence initial={false} mode="popLayout">
        {visible.map((item) => {
          const tone = item.tone ?? 'neutral';
          return (
            <motion.button
              key={item.id}
              type="button"
              layout
              onClick={item.onClick}
              transition={spring}
              whileTap={reduceMotion ? undefined : { scale: 0.96 }}
              initial={reduceMotion ? false : { opacity: 0, scale: 0.88, x: -6 }}
              animate={{ opacity: 1, scale: 1, x: 0 }}
              exit={reduceMotion ? undefined : { opacity: 0, scale: 0.88, x: -6 }}
              className={`relative inline-flex h-10 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-full px-3 text-[13px] font-semibold transition-colors motion-fast focus-visible:outline-none focus-visible:ring-2 ${
                item.active ? ROOM_ACTION_ACTIVE[tone] : ROOM_ACTION_IDLE[tone]
              } ${tone === 'danger' ? 'focus-visible:ring-red-200' : 'focus-visible:ring-slate-300'}`}
            >
              <AnimatePresence initial={false} mode="wait">
                <motion.span
                  key={item.label}
                  initial={reduceMotion ? false : { opacity: 0, y: 3 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduceMotion ? undefined : { opacity: 0, y: -3 }}
                  transition={{ duration: reduceMotion ? 0 : 0.14, ease: [0.23, 1, 0.32, 1] }}
                  className="relative z-10 inline-flex min-w-0 items-center gap-1.5"
                >
                  {item.icon}
                  <span className="truncate">{item.label}</span>
                </motion.span>
              </AnimatePresence>
            </motion.button>
          );
        })}
      </AnimatePresence>
    </motion.div>
  );
};

export type ScreenShareViewerConnectingStage = 'fetching_ice' | 'connecting_signaling' | 'connecting_media' | 'waiting_stream' | '';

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
  localPeerId: string | null | undefined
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
  steps: readonly ScreenShareViewerConnectingStage[]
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
  stopViewing,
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
  // 链接可用 = 信令就绪 且 房号没过期。任一不成立，这个链接就指向一个连不上的分享。
  const linkUsable = isShareLinkUsable(isShareLive, shareRoomExpired);
  // 房主「结束房间」才会销毁房号与聊天；普通成员只是离开，房间对其他人继续存在。
  const leaveLabel = isRoomHost ? '结束房间' : '离开房间';
  // 只要还在房间里，就保持共享工具条/聊天入口，而不是退回大标题落地页。
  // 房间共享槽：active 是别人 → watching（可顶替）；active 是自己时仍算共享端，
  // 不能因为槽里有值就把自己当成观看端，否则顶替成功后界面不会切到共享工具条。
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
  // 观看端建连失败 / 共享中断的终态：此时没有画面也没有可看的链接，只留说明与重试/取消。
  const viewerConnectionError = Boolean(error && targetSharerId && !isConnecting && !isViewing && !isSharing);
  // 观看端（含已进房等待共享）只渲染观看态舞台，绝不能再叠一张「还没有人共享屏幕」
  // 的空闲卡与「开始共享」按钮，否则等待态会变成双舞台、卡片高度被撑高。
  const slotIdle = !isViewerSession && deriveIsShareSlotIdle({
    inRoomShell,
    isSharing,
    isViewing,
    isConnecting,
    viewerSharePaused,
    slotActiveIsOther,
  });
  const reduceMotion = useReducedMotion();

  // 共享端自己的预览控件：本地预览默认静音（避免扬声器回收自己的声音），
  // 用户可临时开声音自检；画中画 / 全屏都作用在这块真实视频上，不是装饰按钮。
  const sharerContainerRef = useRef<HTMLDivElement | null>(null);
  const [sharerPreviewMuted, setSharerPreviewMuted] = useState(true);
  const [sharerPip, setSharerPip] = useState(false);
  const [sharerFullscreen, setSharerFullscreen] = useState(false);
  const [shareStartedAt, setShareStartedAt] = useState<number | null>(null);
  const [shareElapsed, setShareElapsed] = useState(0);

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

  // 观看端建连的四个阶段：把「系统正在做什么」摊成一条可见的进度轨，
  // 而不是只留一个转圈图标（.impeccable：动效要成为系统在工作的证据）。
  const viewerStageSteps = ['fetching_ice', 'connecting_signaling', 'connecting_media', 'waiting_stream'] as const;
  const viewerStageIndex = indexViewerStage(viewerConnectingStage, viewerStageSteps);

  const viewerContainerRef = useRef<HTMLDivElement | null>(null);
  const viewerElRef = useRef<HTMLVideoElement | null>(null);
  const hideControlsTimerRef = useRef<number | null>(null);
  const [viewerMuted, setViewerMuted] = useState(false);
  const [viewerVolume, setViewerVolume] = useState(100);
  const [viewerFullscreen, setViewerFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [pipSupported, setPipSupported] = useState(false);
  const [viewerPip, setViewerPip] = useState(false);
  const [showEndConfirm, setShowEndConfirm] = useState(false);
  const [showTakeoverConfirm, setShowTakeoverConfirm] = useState(false);
  // 互动卡（语音/聊天）默认折叠：进房后先收起，点标题条再展开；桌面端恒为展开的两栏。
  const [interactionOpen, setInteractionOpen] = useState(false);
  const showInteractionPanel = inRoomShell && interactionOpen;
  const interactionTriggerRef = useRef<HTMLButtonElement | null>(null);
  const isMobileInteractionViewport = useIsMobileInteractionViewport();

  // 桌面端（>1260px 且右侧放得下）把互动面板做成贴着共享卡右缘的浮层：位置每次由
  // 共享卡实测 rect 决定，共享卡保持居中、尺寸不变，面板在它右侧新增，互不推挤也不遮挡；
  // 窄屏回退为普通块堆叠在共享卡下方。浮层高度 = 共享卡高度，保证两卡等高。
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

  // 三档布局：<640 底部抽屉（不占卡片文档流）；640–1260 卡内堆叠；>1260 贴卡片右缘浮层。
  const interactionPanelLayout = resolveInteractionPanelLayout(
    interactionPanelMode,
    isMobileInteractionViewport,
    sidePanelRect !== null,
  );
  const handleInteractionOpenChange = useCallback(
    (open: boolean) => {
      if (open) {
        // 展开前同步量好共享卡 rect，浮层首帧即定位到右侧，避免先出现在下方再跳位。
        measureSidePanel();
      } else {
        setSidePanelRect(null);
      }
      setInteractionOpen(open);
    },
    [measureSidePanel],
  );

  const attachViewerVideo = useCallback(
    (element: HTMLVideoElement | null) => {
      viewerElRef.current = element;
      viewerVideoRef(element);
    },
    [viewerVideoRef]
  );

  const syncViewerState = useCallback(() => {
    const element = viewerElRef.current;
    if (!element) return;
    setViewerMuted(element.muted);
    setViewerVolume(Math.round(element.volume * 100));
    if (element.paused) setControlsVisible(true);
  }, []);

  useEffect(() => {
    setPipSupported(document.pictureInPictureEnabled === true);
  }, []);

  useEffect(() => {
    const element = viewerElRef.current;
    if (!element) return;
    syncViewerState();
    const handleEnterPip = () => setViewerPip(true);
    const handleLeavePip = () => setViewerPip(false);
    element.addEventListener('play', syncViewerState);
    element.addEventListener('pause', syncViewerState);
    element.addEventListener('volumechange', syncViewerState);
    element.addEventListener('enterpictureinpicture', handleEnterPip);
    element.addEventListener('leavepictureinpicture', handleLeavePip);
    return () => {
      element.removeEventListener('play', syncViewerState);
      element.removeEventListener('pause', syncViewerState);
      element.removeEventListener('volumechange', syncViewerState);
      element.removeEventListener('enterpictureinpicture', handleEnterPip);
      element.removeEventListener('leavepictureinpicture', handleLeavePip);
    };
  }, [isViewing, syncViewerState]);

  useEffect(() => {
    const handleFullscreenChange = () => {
      setViewerFullscreen(document.fullscreenElement === viewerContainerRef.current);
      setSharerFullscreen(document.fullscreenElement === sharerContainerRef.current);
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      if (hideControlsTimerRef.current !== null) window.clearTimeout(hideControlsTimerRef.current);
    };
  }, []);

  // 控件条只包一层渐变，鼠标停留时显形；遮挡画面时间越长越好，因为这是观看态。
  const revealControls = useCallback(() => {
    setControlsVisible(true);
    if (hideControlsTimerRef.current !== null) window.clearTimeout(hideControlsTimerRef.current);
    hideControlsTimerRef.current = window.setTimeout(() => {
      const focused = Boolean(viewerContainerRef.current?.contains(document.activeElement));
      setControlsVisible(Boolean(viewerElRef.current?.paused) || focused);
    }, 2600);
  }, []);

  const concealControls = useCallback(() => {
    if (hideControlsTimerRef.current !== null) window.clearTimeout(hideControlsTimerRef.current);
    const focused = Boolean(viewerContainerRef.current?.contains(document.activeElement));
    if (!viewerElRef.current?.paused && !focused) setControlsVisible(false);
  }, []);

  // 观看端只调音量，不给暂停：直播画面一暂停就断了，那个按钮没有意义。
  const changeViewerVolume = useCallback(
    (next: number[]) => {
      const element = viewerElRef.current;
      if (!element) return;
      const value = next[0] ?? 0;
      element.volume = value / 100;
      if (value > 0 && element.muted) element.muted = false;
      setViewerVolume(value);
      setViewerMuted(element.muted);
      revealControls();
    },
    [revealControls]
  );

  const toggleViewerMute = useCallback(() => {
    const element = viewerElRef.current;
    if (!element) return;
    element.muted = !element.muted;
    setViewerMuted(element.muted);
    revealControls();
  }, [revealControls]);

  const toggleViewerPictureInPicture = useCallback(async () => {
    const element = viewerElRef.current;
    if (!element || !document.pictureInPictureEnabled) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await element.requestPictureInPicture();
      }
    } catch {
      // 浏览器可能拒绝（画面尚未就绪、或正处于系统全屏）：保持原状，不改按钮状态
    }
    revealControls();
  }, [revealControls]);

  const toggleViewerFullscreen = useCallback(() => {
    const container = viewerContainerRef.current;
    const element = viewerElRef.current;
    if (!container || !element) return;
    if (document.fullscreenElement) {
      if (typeof document.exitFullscreen === 'function') {
        void document.exitFullscreen().catch(() => {});
      }
      return;
    }
    if (typeof container.requestFullscreen === 'function') {
      void container.requestFullscreen().catch(() => {});
      return;
    }
    // iOS Safari 只允许 video 元素自身进入全屏，走原生播放器界面。
    (element as HTMLVideoElement & { webkitEnterFullscreen?: () => void }).webkitEnterFullscreen?.();
  }, []);

  const toggleSharerPreviewMute = useCallback(() => {
    const element = sharerVideoRef.current;
    if (!element) return;
    element.muted = !element.muted;
    setSharerPreviewMuted(element.muted);
  }, [sharerVideoRef]);

  const toggleSharerPictureInPicture = useCallback(async () => {
    const element = sharerVideoRef.current;
    if (!element || !document.pictureInPictureEnabled) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await element.requestPictureInPicture();
      }
    } catch {
      // 浏览器拒绝时保持原状
    }
    setSharerPip(Boolean(document.pictureInPictureElement));
  }, [sharerVideoRef]);

  const toggleSharerFullscreen = useCallback(() => {
    const container = sharerContainerRef.current;
    const element = sharerVideoRef.current;
    if (document.fullscreenElement) {
      if (typeof document.exitFullscreen === 'function') void document.exitFullscreen().catch(() => {});
      return;
    }
    if (container && typeof container.requestFullscreen === 'function') {
      void container.requestFullscreen().catch(() => {});
      return;
    }
    (element as HTMLVideoElement & { webkitEnterFullscreen?: () => void } | null)?.webkitEnterFullscreen?.();
  }, [sharerVideoRef]);

  // 系统分享面板（移动端、Chrome/Edge 桌面可用）；不支持时退回复制，避免按钮点了没反应。
  const shareLinkToApps = useCallback(() => {
    if (!shareLink) return;
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      navigator.share({ title: 'AeroDrop 屏幕共享', url: shareLink }).catch(() => {
        // 用户取消、或系统拒绝分享：保持界面不变
      });
      return;
    }
    copyShareLink();
  }, [shareLink, copyShareLink]);

  // 进房后默认只显示共享卡；点共享卡右上角「互动」按钮才展开聊天/语音面板：
  // 窄屏（<640）为底部抽屉，中宽在卡内堆叠，>1260 是右侧浮层。
  // 落地页/未进房时只保留单列共享卡；互动面板由 inRoomShell 门控。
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

  // 共享状态贯穿卡片头部与实时链接条：共享中把观众数/时长收进标题区，链接条只保留操作。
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
  const shareIconTone = isSharing && linkUsable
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

  // 实时链接条三态常驻：未开始 / 共享中 / 观看都显示，只有副文案随状态变化。
  const shareLinkCard = shareLink ? (
    <div className="mb-3 rounded-control border border-slate-200/80 bg-slate-50/70 p-1.5">
      <div className="flex items-center gap-2">
        <span
          className={'flex h-8 w-8 shrink-0 items-center justify-center rounded-control ring-1 ' + (isViewerSession ? 'bg-white text-slate-500 ring-slate-200/70' : 'bg-white text-brand-600 ring-brand-100')}
          aria-hidden="true"
        >
          {isViewerSession ? <Link2 size={14} /> : <UserPlus size={14} />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">实时链接</span>
            {!isViewerSession && <span className="text-[10px] font-medium text-brand-600">邀请观众</span>}
          </div>
          <a
            href={shareLink}
            target="_blank"
            rel="noopener noreferrer"
            aria-disabled={!linkUsable}
            /* 失效链接不能只靠 pointer-events 拦鼠标：键盘 Tab 仍会聚焦到一个
               aria-disabled 的链接上。直接移出焦点序列。 */
            tabIndex={linkUsable ? undefined : -1}
            className={'mt-0.5 block truncate rounded-sm font-mono text-[12px] leading-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300 ' + (linkUsable ? 'text-slate-600 hover:text-brand-700 hover:underline' : 'text-slate-400 pointer-events-none')}
            title={shareLink}
          >
            {shareLink}
          </a>
        </div>
        <button
          onClick={() => {
            copyShareLink?.();
            if (linkUsable) toast.success('邀请链接已复制');
          }}
          disabled={!linkUsable}
          className={'inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-full border px-2.5 text-[12px] font-medium transition-[color,background-color,border-color,transform] motion-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300 motion-safe:active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100 ' + (copied ? 'border-green-200 bg-green-50 text-green-700' : 'border-slate-200 bg-white text-slate-700 hover:border-brand-200 hover:bg-brand-50 hover:text-brand-700')}
          title={linkUsable ? '复制分享链接' : shareRoomExpired ? '分享链接已失效' : '分享链接暂不可用'}
          aria-label="复制分享链接"
        >
          {copied ? <Check size={13} className="text-green-600" /> : <Copy size={13} />}
          <span aria-live="polite">{copied ? '已复制' : '复制'}</span>
        </button>
        <button
          onClick={shareLinkToApps}
          disabled={!linkUsable}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-400 transition-[color,background-color,transform] motion-fast hover:bg-white hover:text-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300 motion-safe:active:scale-[0.94] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100"
          title={linkUsable ? '分享链接' : shareRoomExpired ? '分享链接已失效' : '分享链接暂不可用'}
          aria-label="分享链接"
        >
          <Share2 size={14} />
        </button>
      </div>
      {!showShareMeta && (viewerWaitingForShare || viewerSharePaused) && (
        <p className="mt-1 px-1 text-[12px] font-medium text-slate-500">
          {viewerWaitingForShare ? '已在房间中，等待共享开始' : '等待共享者重新开始共享'}
        </p>
      )}
      {shareRoomExpired && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {/* 链接作废后画面还在，但新观众进不来：这里必须有直接重建房号的入口，
              不能只剩一行「需要重新开始共享」让用户自己去找。 */}
          <button
            onClick={startScreenShare}
            disabled={typeof shareRoomRetrySeconds === 'number'}
            className="inline-flex h-9 items-center justify-center gap-2 rounded-full bg-brand-600 px-4 text-sm font-medium text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-brand-600"
          >
            <RefreshCw size={16} />
            重新开始共享
          </button>
          {typeof shareRoomRetrySeconds === 'number' && (
            <span className="text-xs text-amber-600 tabular-nums">
              {shareRoomRetrySeconds} 秒后可重试
            </span>
          )}
          <span className="text-xs text-amber-600">
            分享链接已失效，需要重新开始共享才能让新观众加入；重新开始会新建房间，正在观看的观众会断开
          </span>
        </div>
      )}
      {!shareRoomExpired && !isShareLive && (
        <p className="mt-2 text-xs text-amber-600">
          {hasBeenReady ? '信令中断，新观众暂时无法加入' : '正在连接服务器，连上后新观众即可加入'}
        </p>
      )}
      {linkUsable && shareRoomRenewalWarning && (
        <p className="mt-2 text-xs text-amber-600">
          分享链接续期失败，到期后观众将无法再加入
        </p>
      )}
    </div>
  ) : null;

  return (
    <div className="w-full mx-auto">
      {/* Radix Collapsible（WAI-ARIA Disclosure 模式）统一驱动「互动」按钮与右栏聊天面板：
          一个 Trigger 同时承担展开/收起，状态经 onOpenChange 同步 interactionOpen。 */}
      <Collapsible.Root
        open={showInteractionPanel}
        onOpenChange={handleInteractionOpenChange}
        asChild
      >
      {/* 布局要点：共享卡固定 max-w-xl（576px）且始终居中——与上方「发送/接收/共享」分段控件
          左右对齐；互动面板在桌面端（>1260px）是贴在共享卡右缘的 fixed 浮层（portal 到 body），
          不参与文档流、不挤压共享卡，因此两态共享卡的 x/width/常规高度保持一致；异常长内容时共享卡随内容增高、不内滚，浮层高度跟随卡片高度。
          窄屏（<640）改为底部抽屉（同样不占文档流），640–1260 回退为堆叠在卡片下方。 */}
      <div className="mx-auto flex w-full flex-col items-center gap-4">
        <div ref={cardRef} className={`w-full max-w-xl min-w-0 shrink-0 flex flex-col bg-white rounded-card shadow-[0_8px_24px_rgba(15,23,42,0.06)] border border-slate-100 transition-colors motion-base animate-slide-up p-5 sm:p-6 min-h-0 sm:min-h-[560px]`}>
        {/* 卡片头部：未进房时保持居中引导；进房后压成单行工具条，标题右侧直接承载
            共享状态、观众数与时长，避免再单独占一块状态区。 */}
        <div className={inRoomShell ? 'relative mb-6 flex min-h-12 items-center justify-between gap-3 text-left' : 'relative mb-5 text-center'}>
          {inRoomShell ? (
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <span className={'flex h-9 w-9 shrink-0 items-center justify-center rounded-control ' + shareIconTone} aria-hidden="true">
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
                      className={'inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] font-semibold ' + (isSharing && linkUsable ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700')}
                    >
                      <span className="relative inline-flex h-1.5 w-1.5 items-center justify-center" aria-hidden="true">
                        {isSharing && linkUsable && !reduceMotion && (
                          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                        )}
                        <span className={'relative inline-flex h-1.5 w-1.5 rounded-full ' + (isSharing && linkUsable ? 'bg-emerald-500' : 'bg-amber-500')} />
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
                      ) : '等待观众加入'}
                    </span>
                    <span className="hidden shrink-0 items-center gap-1 tabular-nums sm:inline-flex">
                      <Clock size={12} className="text-slate-400" aria-hidden="true" />
                      <span aria-hidden="true" className="inline-flex items-center gap-0.5">
                        <span>已共享</span>
                        <span className="inline-flex items-center">
                          <NumberFlow value={Math.floor(shareElapsed / 60)} format={{ minimumIntegerDigits: 2, useGrouping: false }} className="inline-block tabular-nums" respectMotionPreference />
                          <span>:</span>
                          <NumberFlow value={shareElapsed % 60} format={{ minimumIntegerDigits: 2, useGrouping: false }} className="inline-block tabular-nums" respectMotionPreference />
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

        {inRoomShell && !viewerConnectionError && !isSharing && !sharePaused && !isViewing && !viewerSharePaused && !viewerWaitingForShare && !slotIdle && shareLinkCard}

        {error && !(targetSharerId && !isConnecting && !isViewing && !isSharing) && (
          /* 阻断性错误（采集失败、信令拒绝、超时）要立刻念出来：这是「现在做不了事」，
             不是「稍后会好」的过程信息，所以用 assertive 而不是 polite。 */
          <div
            role="alert"
            aria-live="assertive"
            className="mb-6 p-4 bg-red-50 border border-red-200 rounded-card flex items-center gap-3"
          >
            <AlertCircle size={20} className="text-red-500 flex-shrink-0" />
            <span className="min-w-0 flex-1 text-sm break-words text-red-700">{error}</span>
            {/* 信令抖一下就会落一条错误：没有关闭入口的话它会一直占着版面，
                而且和真实状态（画面还在）互相矛盾。 */}
            <button
              onClick={dismissError}
              className="inline-flex min-w-8 min-h-8 shrink-0 items-center justify-center rounded-control text-red-500 transition-colors hover:bg-red-100"
              aria-label="关闭提示"
            >
              <X size={16} />
            </button>
          </div>
        )}

        {isConnecting && (
          /* 连接阶段是过程信息：读屏用户需要知道「还在连」，但不该打断正在听的内容。 */
          <div
            role="status"
            aria-live="polite"
            className="mb-6 flex flex-col items-center justify-center py-12"
          >
            <Loader2 size={32} className="text-brand-600 animate-spin mb-4" />
            <p className="text-sm text-slate-600 font-medium mb-4">
              {viewerConnectingStage === 'fetching_ice' && '正在获取网络配置...'}
              {viewerConnectingStage === 'connecting_signaling' && '正在连接信号服务器...'}
              {viewerConnectingStage === 'connecting_media' && '正在建立媒体通道...'}
              {viewerConnectingStage === 'waiting_stream' && '正在等待屏幕画面...'}
              {!viewerConnectingStage && '正在连接到屏幕共享...'}
            </p>
            {/* 四段进度：已完成段变浅蓝短线、当前段拉长，给「还在推进」一个可见的节奏。 */}
            <div className="flex items-center gap-2" aria-hidden="true">
              {viewerStageSteps.map((step, index) => {
                const done = viewerStageIndex >= 0 && index < viewerStageIndex;
                const active = index === viewerStageIndex;
                return (
                  <span
                    key={step}
                    className={`h-1.5 rounded-full transition-width motion-base ${
                      active
                        ? 'w-7 bg-brand-500'
                        : done
                          ? 'w-3.5 bg-brand-300'
                          : 'w-3.5 bg-slate-200'
                    }`}
                  />
                );
              })}
            </div>
          </div>
        )}

        {/* 操作按钮放在 live region 外面：读屏只该听见「还在连」，不该把按钮念成状态更新。 */}
        {isConnecting && (
          <div className="mb-6 flex justify-center">
            <button
              onClick={cancelConnecting}
              className="flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-medium text-slate-600 hover:text-slate-800 border border-slate-300 rounded-full hover:bg-slate-100 transition-colors"
            >
              <X size={16} />
              取消连接
            </button>
          </div>
        )}

        {viewerConnectionError && (
          <div className="flex flex-1 flex-col items-center justify-center px-2 py-10 text-center">
            <div
              className="mb-5 inline-flex h-14 w-14 items-center justify-center rounded-full bg-slate-100 text-slate-400"
              aria-hidden="true"
            >
              <MonitorOff size={26} />
            </div>
            <div role="alert" aria-live="assertive">
              <p className="mx-auto max-w-sm text-[15px] font-medium leading-relaxed text-slate-700">{error}</p>
            </div>
            {roomRetained && (
              <p className="mt-2 max-w-xs text-[13px] leading-relaxed text-slate-500">
                房间与聊天仍保留，可等待对方重新开始共享，或稍后重试。
              </p>
            )}
            <div className="mt-6 flex items-center gap-2.5">
              <button
                onClick={retryConnection}
                disabled={typeof viewerRetrySeconds === 'number'}
                aria-describedby={
                  typeof viewerRetrySeconds === 'number' ? 'viewer-retry-cooldown-hint' : undefined
                }
                className="inline-flex h-10 items-center justify-center gap-2 rounded-full bg-brand-600 px-5 text-sm font-medium text-white transition-colors motion-fast hover:bg-brand-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-brand-600"
              >
                <RefreshCw size={16} />
                重试连接
              </button>
              <button
                onClick={dismissConnectionError}
                className="inline-flex h-10 items-center justify-center gap-2 rounded-full border border-slate-200 bg-white px-5 text-sm font-medium text-slate-600 transition-colors motion-fast hover:bg-slate-50 hover:text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-300"
              >
                <X size={16} />
                取消
              </button>
            </div>
            {typeof viewerRetrySeconds === 'number' && (
              <span className="mt-3 text-xs tabular-nums text-slate-400" aria-hidden="true">
                {viewerRetrySeconds} 秒后可重试
              </span>
            )}
            {typeof viewerRetrySeconds === 'number' && (
              <span id="viewer-retry-cooldown-hint" className="sr-only" role="status" aria-live="polite">
                {`${Math.ceil(viewerRetrySeconds / 10) * 10} 秒内可重试`}
              </span>
            )}
          </div>
        )}

        {viewerSharePaused && (
          <div
            role="status"
            aria-live="polite"
            aria-busy={viewerReconnecting || undefined}
            className="relative mb-6 aspect-video overflow-hidden rounded-[16px] border border-slate-100 bg-slate-900 shadow-sm"
          >
            <WindowStageSkeleton />
            <motion.div
              initial={reduceMotion ? false : { opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: reduceMotion ? 0 : 0.24, ease: [0.23, 1, 0.32, 1] }}
              className="absolute inset-0 flex flex-col items-center justify-center bg-black/45 px-6 text-center"
            >
              <div className="mb-3 inline-flex h-12 w-12 items-center justify-center rounded-control bg-white/15 text-white ring-1 ring-white/25">
                <Eye size={24} />
              </div>
              <p className="text-base font-semibold text-white">共享已停止</p>
              <p className="mt-1 max-w-sm text-sm text-white/70">
                房间与聊天仍保留，等待共享者重新开始共享。
              </p>
              {viewerReconnecting && (
                <p className="mt-3 inline-flex items-center gap-2 text-sm text-white/70">
                  <Loader2 size={16} className="animate-spin" />
                  正在重新连接屏幕共享…
                </p>
              )}
            </motion.div>
          </div>
        )}

        {viewerSharePaused && shareLinkCard}
        {viewerSharePaused && !slotActiveIsOther && (
          <RoomActionBar
            items={[
              { id: 'start', label: '开始共享', icon: <Play size={17} fill="currentColor" />, onClick: startScreenShare, tone: 'brand', active: true },
              { id: 'leave', label: leaveLabel, icon: <LogOut size={17} />, onClick: () => setShowEndConfirm(true), tone: 'danger' },
            ]}
          />
        )}

        {viewerWaitingForShare && !isViewing && !isConnecting && !slotActiveIsOther && (
          <>
            <div
              role="status"
              aria-live="polite"
              className="relative mb-6 aspect-video overflow-hidden rounded-[16px] border border-slate-100 bg-slate-900 shadow-sm"
            >
              <WindowStageSkeleton label="对方还没有开始共享，正在等待…" />
              <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-2 p-3">
                <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-slate-700/90 px-2.5 py-1 text-xs font-semibold text-white shadow-sm">
                  <span className="h-2 w-2 rounded-full bg-white/80" />
                  等待中
                </span>
              </div>
            </div>
            {shareLinkCard}
            <RoomActionBar
              items={[
                { id: 'start', label: '开始共享', icon: <Play size={17} fill="currentColor" />, onClick: startScreenShare, tone: 'brand', active: true },
                { id: 'leave', label: leaveLabel, icon: <LogOut size={17} />, onClick: () => setShowEndConfirm(true), tone: 'danger' },
              ]}
            />
          </>
        )}

        {isViewing && (
          <>
            <div
              ref={viewerContainerRef}
              className={`mb-6 relative group overflow-hidden border border-slate-100 bg-slate-900 shadow-sm ${
                viewerFullscreen ? 'flex h-screen items-center justify-center rounded-none' : 'aspect-video rounded-[16px]'
              }`}
              onPointerEnter={revealControls}
              onPointerMove={revealControls}
              onPointerLeave={concealControls}
              onFocusCapture={revealControls}
              onBlurCapture={concealControls}
            >
              <video
                ref={attachViewerVideo}
                autoPlay
                playsInline
                className={`absolute inset-0 h-full w-full object-cover ${viewerFullscreen ? '' : 'rounded-[16px]'}`}
              />

              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-[72px] bg-gradient-to-t from-black/50 to-transparent"
              />
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 top-0 h-[72px] bg-gradient-to-b from-black/45 to-transparent"
              />

              {/* 观看状态与画质叠进画面。 */}
              <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-end gap-2 p-3">
                <span className="inline-flex items-center gap-1 rounded-full bg-black/45 px-2.5 py-1 text-xs font-medium tabular-nums text-slate-200 ring-1 ring-white/10">
                  画质 {qualityLabels[remoteQuality]}
                </span>
              </div>

              {/* 观看控制条：声音与视图操作。音量不常显——悬停或聚焦喇叭时才弹出滑块，
                  让画面保持干净。滑块用 Radix Slider（项目已在用的开源组件库），可键盘操作。 */}
              <div
                role="group"
                aria-label="观看控制"
                className={`absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-white/20 bg-black/65 p-1.5 shadow-lg backdrop-blur transition-opacity motion-base ${
                  controlsVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
                }`}
              >
                <div className="group/volume flex items-center">
                  <button
                    type="button"
                    onClick={toggleViewerMute}
                    aria-label={viewerMuted ? '取消静音' : '静音'}
                    title={viewerMuted ? '取消静音' : '静音'}
                    className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white transition-colors motion-fast hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                  >
                    {viewerMuted || viewerVolume === 0 ? (
                      <VolumeX size={16} />
                    ) : viewerVolume < 50 ? (
                      <Volume1 size={16} />
                    ) : (
                      <Volume2 size={16} />
                    )}
                  </button>

                  {/* 音量滑块内嵌在同一条控制条里：平时收成 0 宽，悬停喇叭或键盘聚焦时平滑展开，
                      不另起浮层，避免画面上多出一块孤立的小黑块。 */}
                  <div className="flex w-0 items-center overflow-hidden opacity-0 transition-[width,opacity] motion-base group-hover/volume:w-24 group-hover/volume:opacity-100 group-focus-within/volume:w-24 group-focus-within/volume:opacity-100">
                    <Slider.Root
                      className="relative flex h-6 w-full min-w-0 grow touch-none select-none items-center px-1.5"
                      value={[viewerMuted ? 0 : viewerVolume]}
                      min={0}
                      max={100}
                      step={5}
                      onValueChange={changeViewerVolume}
                    >
                      <Slider.Track className="relative h-1 grow overflow-hidden rounded-full bg-white/25">
                        <Slider.Range className="absolute h-full rounded-full bg-white" />
                      </Slider.Track>
                      <Slider.Thumb
                        aria-label="音量"
                        className="block h-3 w-3 rounded-full bg-white shadow ring-1 ring-black/10 transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 motion-safe:hover:scale-110"
                      />
                    </Slider.Root>
                  </div>
                </div>

                <span aria-hidden="true" className="mx-0.5 h-5 w-px shrink-0 bg-white/15" />

                {pipSupported && (
                  <button
                    type="button"
                    onClick={() => void toggleViewerPictureInPicture()}
                    aria-label={viewerPip ? '退出画中画' : '画中画'}
                    title={viewerPip ? '退出画中画' : '画中画'}
                    className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white transition-colors motion-fast hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                  >
                    <PictureInPicture size={16} />
                  </button>
                )}
                <button
                  type="button"
                  onClick={toggleViewerFullscreen}
                  aria-label={viewerFullscreen ? '退出全屏' : '全屏'}
                  title={viewerFullscreen ? '退出全屏' : '全屏'}
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white transition-colors motion-fast hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                >
                  {viewerFullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
                </button>
              </div>

              {needsPlayClick && (
                <div
                  className="absolute inset-0 flex flex-col items-center justify-center bg-black/60 cursor-pointer"
                  onClick={onViewerPlayClick}
                >
                  <div className="w-16 h-16 rounded-full bg-white/20 flex items-center justify-center mb-3">
                    <Play size={32} className="text-white ml-1" fill="white" />
                  </div>
                  <p className="text-white text-sm">点击开始观看</p>
                </div>
              )}
            </div>

            {shareLinkCard}

            {/* 他人也在共享槽时，下面统一的操作条已含离开/结束房间，这里不再重复一颗。 */}
            {!slotActiveIsOther && (
              <RoomActionBar
                items={[
                  {
                    id: 'leave',
                    label: leaveLabel,
                    icon: <LogOut size={16} />,
                    onClick: () => setShowEndConfirm(true),
                    tone: 'danger',
                  },
                ]}
              />
            )}
          </>
        )}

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
                onClick: () => setShowEndConfirm(true),
                tone: 'danger',
              },
            ]}
          />
        )}

        {!isViewing && !isConnecting && (
          <>
            {sharerFailure && !isSharing && (
              /* 信令终态：不能只弹 toast。绿色 LIVE 消失、预览停止、链接作废，
                 这里说明原因并给一条重新开始的路。 */
              <div className="mb-4 rounded-card border border-red-200 bg-red-50 p-4">
                {/* live region 只包住「发生了什么」：按钮和每秒变化的倒计时都不能进来，
                    否则读屏会把可聚焦控件当通告、或每秒重播整段原因。 */}
                <div role="alert" aria-live="assertive">
                  <div className="flex items-start gap-3">
                    <AlertTriangle size={20} className="mt-0.5 shrink-0 text-red-500" />
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-red-700">
                        {sharerFailure.hadShareLink ? '共享已中断' : '未能开始共享'}
                      </p>
                      <p className="mt-1 break-words text-sm text-red-700/90">{sharerFailure.message}</p>
                      {/* 没有链接时不能说「此前分享的链接已失效」：那句话会让人以为刚发出去的
                          链接死了，而实际上观众从来没拿到过链接。 */}
                      {sharerFailure.hadShareLink && (
                        <p className="mt-1 text-xs text-red-600/80">
                          此前分享的链接已失效，观众无法再加入。
                        </p>
                      )}
                    </div>
                  </div>
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button
                    onClick={startScreenShare}
                    disabled={typeof shareRoomRetrySeconds === 'number'}
                    aria-describedby={
                      typeof shareRoomRetrySeconds === 'number' ? 'share-terminal-cooldown-hint' : undefined
                    }
                    className="inline-flex h-9 items-center justify-center gap-2 rounded-full bg-brand-600 px-4 text-sm font-medium text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-brand-600"
                  >
                    <Play size={16} fill="currentColor" />
                    重新开始共享
                  </button>
                  <button
                    onClick={dismissSharerFailure}
                    className="inline-flex h-9 items-center justify-center gap-2 rounded-full border border-slate-300 px-4 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100"
                  >
                    <X size={16} />
                    关闭
                  </button>
                  {/* 服务端已经告诉我们还要等多久：把秒数显示出来，比只留一个灰按钮有用。
                      它在 alert 之外、并被按钮的 aria-describedby 引用。 */}
                  {typeof shareRoomRetrySeconds === 'number' && (
                    <span
                      id="share-terminal-cooldown-hint"
                      className="text-xs text-red-600/80 tabular-nums"
                    >
                      {shareRoomRetrySeconds} 秒后可重试
                    </span>
                  )}
                </div>
              </div>
            )}

            {(isSharing || sharePaused) && (
              <div
                ref={sharerContainerRef}
                className={`relative mb-6 aspect-video overflow-hidden border border-slate-100 bg-slate-900 shadow-sm ${
                  sharerFullscreen ? 'flex h-screen items-center justify-center rounded-none' : 'rounded-[16px]'
                }`}
              >
                <WindowStageSkeleton label={isSharing ? undefined : '共享已暂停'} />
                <video
                  ref={sharerVideoRef}
                  autoPlay
                  playsInline
                  muted={sharerPreviewMuted}
                  className={`absolute inset-0 h-full w-full object-cover transition-opacity motion-base ${
                    isSharing ? 'opacity-100' : 'pointer-events-none opacity-0'
                  } ${sharerFullscreen ? '' : 'rounded-[16px]'}`}
                />

                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 bottom-0 h-[72px] bg-gradient-to-t from-black/50 to-transparent"
                />
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 top-0 h-[72px] bg-gradient-to-b from-black/45 to-transparent"
                />

                {sharePaused && (
                  <div
                    role="status"
                    aria-live="polite"
                    className="absolute inset-0 flex flex-col items-center justify-center bg-black/45 px-6 text-center"
                  >
                    <div className="mb-3 inline-flex h-12 w-12 items-center justify-center rounded-control bg-white/15 text-white ring-1 ring-white/25">
                      <Monitor size={24} />
                    </div>
                    <p className="text-base font-semibold text-white">共享已暂停</p>
                    <p className="mt-1 max-w-sm text-sm text-white/70">
                      {viewerCount > 0
                        ? '没有在发送屏幕画面。房间、聊天和观看者都还在。'
                        : '没有在发送屏幕画面。房间与聊天仍保留。'}
                    </p>
                    <span className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-700">
                      <span className="h-2 w-2 rounded-full bg-amber-500" />
                      已停止 · 房间保留
                    </span>
                  </div>
                )}

                {isSharing && (
                  <>
                    <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-end gap-2 p-3">
                      {/* 常规视图顶部已经有「正在共享 · N 位观众」状态，视频内再放一枚会压住共享内容；只在全屏（没有 header）时显示。 */}
                      {linkUsable && sharerFullscreen && (
                        <span className="mr-auto inline-flex shrink-0 items-center gap-1.5 rounded-full bg-black/45 px-2.5 py-1 text-[11px] font-medium text-white ring-1 ring-white/10">
                          <span className="relative flex h-1.5 w-1.5" aria-hidden="true">
                            {!reduceMotion && (
                              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                            )}
                            <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-emerald-400" />
                          </span>
                          正在共享
                        </span>
                      )}
                      <span className="inline-flex items-center gap-1 rounded-full bg-black/45 px-2.5 py-1 text-xs font-medium tabular-nums text-slate-200 ring-1 ring-white/10">
                        {qualityLabels[qualityLevel]} · 60fps
                      </span>
                    </div>

                    <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-white/20 bg-black/65 p-1.5 shadow-lg backdrop-blur">
                      <button
                        type="button"
                        onClick={toggleSharerPreviewMute}
                        aria-label={sharerPreviewMuted ? '取消静音' : '静音'}
                        title={sharerPreviewMuted ? '取消静音（自检声音）' : '静音本地预览'}
                        className="inline-flex h-9 w-9 items-center justify-center rounded-full text-white transition-colors motion-fast hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                      >
                        {sharerPreviewMuted ? <VolumeX size={16} /> : <Volume2 size={16} />}
                      </button>
                      <span aria-hidden="true" className="mx-0.5 h-5 w-px shrink-0 bg-white/15" />
                      {pipSupported && (
                        <button
                          type="button"
                          onClick={() => void toggleSharerPictureInPicture()}
                          aria-label={sharerPip ? '退出画中画' : '画中画'}
                          title={sharerPip ? '退出画中画' : '画中画'}
                          className="inline-flex h-9 w-9 items-center justify-center rounded-full text-white transition-colors motion-fast hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                        >
                          <PictureInPicture size={16} />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={toggleSharerFullscreen}
                        aria-label={sharerFullscreen ? '退出全屏' : '全屏'}
                        title={sharerFullscreen ? '退出全屏' : '全屏'}
                        className="inline-flex h-9 w-9 items-center justify-center rounded-full text-white transition-colors motion-fast hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                      >
                        {sharerFullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}

            {!slotIdle && !viewerConnectionError && !viewerWaitingForShare && !viewerSharePaused && !slotActiveIsOther && shareLinkCard}

            {slotIdle && (
              <>
                <motion.div
                  role="status"
                  aria-live="polite"
                  initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: reduceMotion ? 0 : 0.24, ease: [0.23, 1, 0.32, 1] }}
                  className="relative mb-6 flex min-h-[320px] flex-1 flex-col items-center justify-center overflow-hidden rounded-[16px] border border-slate-100 bg-slate-900 px-6 text-center shadow-sm"
                >
                  <WindowStageSkeleton showControls={false} showBody={false} />
                  <div className="absolute inset-0 bg-slate-950/45" aria-hidden="true" />
                  <span className="absolute left-3 top-3 inline-flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-white/80 ring-1 ring-white/10">
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
                    房间保留中
                  </span>
                  <div className="relative mb-3 inline-flex h-12 w-12 items-center justify-center rounded-control bg-white/15 text-white ring-1 ring-white/25">
                    <MonitorUp size={24} aria-hidden="true" />
                  </div>
                  <p className="relative text-base font-semibold text-white">还没有人共享屏幕</p>
                  <p className="relative mt-1.5 max-w-sm text-[13px] leading-6 text-white/65">
                    房间、聊天和语音仍然保留，开始共享后即可继续。
                  </p>
                  <div className="absolute inset-x-0 bottom-3 flex justify-center px-4">
                    <div className="rounded-full border border-white/10 bg-white/[0.07] px-3 py-1.5">
                      <ShareModePills onDark inset />
                    </div>
                  </div>
                </motion.div>
                {shareLinkCard}
                <RoomActionBar
                  items={[
                    {
                      id: 'start',
                      label: '开始共享',
                      icon: <Play size={17} fill="currentColor" />,
                      onClick: startScreenShare,
                      tone: 'brand',
                      active: true,
                    },
                    {
                      id: 'leave',
                      label: leaveLabel,
                      icon: <LogOut size={17} />,
                      onClick: () => setShowEndConfirm(true),
                      tone: 'danger',
                    },
                  ]}
                />
              </>
            )}

            {/* 终态卡里已经有「重新开始共享」：同一屏再放一颗「开始共享屏幕」是重复 CTA。
                观看端（targetSharerId 还在）也只该重试/取消，不能出现发送端的「开始共享屏幕」。 */}
            {!isSharing && !sharePaused && !sharerFailure && !targetSharerId && !roomRetained && (
              <>
                {!inRoomShell && (
                  <motion.div
                    initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: reduceMotion ? 0 : 0.24, ease: [0.23, 1, 0.32, 1] }}
                    className="mb-4 flex min-h-[320px] flex-1 flex-col items-center justify-center rounded-card border-2 border-dashed border-slate-300 bg-white px-6 text-center"
                  >
                    <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-brand-50 text-brand-600">
                      <MonitorUp size={30} aria-hidden="true" />
                    </div>
                    <p className="text-xl font-medium text-slate-700">还没有开始共享</p>
                    <p className="mt-2 max-w-sm text-sm text-slate-500">把当前屏幕分享给其他设备，对方打开链接即可观看。</p>
                    <ShareModePills />
                  </motion.div>
                )}
                <div className="mt-auto flex flex-col items-center gap-2">
                  <button
                    onClick={startScreenShare}
                    disabled={typeof shareRoomRetrySeconds === 'number'}
                    aria-describedby={typeof shareRoomRetrySeconds === 'number' ? 'share-room-cooldown-hint' : undefined}
                    className="flex w-full items-center justify-center gap-2 rounded-full bg-brand-600 px-6 py-3.5 text-base font-semibold text-white shadow-card transition-ui motion-fast hover:bg-brand-700 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-brand-600"
                  >
                    <MonitorUp size={19} />
                    开始共享屏幕
                  </button>
                  {/* 冷却必须活过「关闭」终态卡：否则关掉卡片再点主按钮就绕过了倒计时。 */}
                  {typeof shareRoomRetrySeconds === 'number' && (
                    <span id="share-room-cooldown-hint" className="text-xs text-slate-500 tabular-nums">
                      {shareRoomRetrySeconds} 秒后可重试
                    </span>
                  )}
                </div>
              </>
            )}

            {(isSharing || sharePaused) && (
              <RoomActionBar
                label="共享操作"
                items={[
                  isSharing && {
                    id: 'switch',
                    label: '切换窗口',
                    icon: <MonitorUp size={15} />,
                    onClick: changeScreenSource,
                  },
                  {
                    id: 'toggle',
                    label: isSharing ? '停止共享' : '开始共享',
                    icon: isSharing ? <StopCircle size={16} /> : <Play size={16} fill="currentColor" />,
                    onClick: isSharing ? stopScreenShare : onResumeShare ?? startScreenShare,
                    tone: isSharing ? 'neutral' : 'brand',
                    active: true,
                  },
                  {
                    id: 'leave',
                    label: leaveLabel,
                    icon: <LogOut size={16} />,
                    onClick: () => setShowEndConfirm(true),
                    tone: 'danger',
                  },
                ]}
              />
            )}

          </>
        )}
        </div>

        {/* 桌面端（>1260px）互动面板为贴在共享卡右缘的 fixed 浮层（portal 到 body，脱离被
            transform 的祖先产生的包含块，才能真正按视口定位而不遮挡卡片）；top/height 跟随
            共享卡实测 rect，所以与共享卡等高、展开/收起共享卡尺寸与位置零变化。
            640–1260 回退为普通块堆叠在共享卡下方；<640 走底部抽屉（InteractionDrawer 自建 portal）。 */}
        {inRoomShell &&
          interactionPanelLayout === 'floating' &&
          sidePanelRect &&
          typeof document !== 'undefined' &&
          createPortal(
            <Collapsible.Content
              id={INTERACTION_PANEL_ID}
              className="fixed z-40 flex min-h-0 flex-col"
              style={{ top: sidePanelRect.top, left: sidePanelRect.left, height: sidePanelRect.height, width: sidePanelRect.width }}
            >
              {chatPanelEl}
            </Collapsible.Content>,
            document.body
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
