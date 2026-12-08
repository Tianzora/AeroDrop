import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion, type Transition } from 'motion/react';
import {
  AppWindow,
  Check,
  Copy,
  Link2,
  Monitor,
  PanelsTopLeft,
  RefreshCw,
  Share2,
  UserPlus,
} from 'lucide-react';
import { toast } from 'sonner';

const SHARE_MODES = ['整个屏幕', '单个窗口', '浏览器标签'] as const;
const SHARE_MODE_ICONS = [Monitor, AppWindow, PanelsTopLeft];

/** 只是说明支持哪些共享源，不是可选按钮：用无边框的窄标签，避免像可点击的 pill。 */
export const ShareModePills: React.FC<{ onDark?: boolean; inset?: boolean }> = ({ onDark, inset }) => (
  <div
    className={
      (inset ? 'mt-0 ' : 'mt-3 ') +
      'flex flex-wrap items-center justify-center gap-x-3 gap-y-1.5 text-[12px] ' +
      (onDark ? 'text-white/60' : 'text-slate-500')
    }
  >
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
export const WindowStageSkeleton: React.FC<{
  label?: string;
  showControls?: boolean;
  showBody?: boolean;
}> = ({ label, showControls = true, showBody = true }) => (
  <>
    <div aria-hidden="true" className="absolute inset-0 rounded-[16px] bg-slate-900" />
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

const ROOM_ACTION_SPRING: Transition = { type: 'spring', stiffness: 438, damping: 25, mass: 1 };

export type RoomActionTone = 'neutral' | 'brand' | 'danger' | 'warn';

export interface RoomActionItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
  tone?: RoomActionTone;
  /** 是否为主操作（实心/描边胶囊）；同一条内只允许一项为 true。 */
  active?: boolean;
}

const ROOM_ACTION_ACTIVE: Record<RoomActionTone, string> = {
  neutral: 'bg-white text-slate-900 ring-1 ring-slate-300 shadow-sm hover:bg-slate-50',
  brand: 'bg-brand-600 text-white shadow-sm shadow-brand-600/25 hover:bg-brand-700',
  danger: 'bg-red-50 text-red-700 ring-1 ring-red-200 hover:bg-red-100',
  warn: 'bg-amber-50 text-amber-800 ring-1 ring-amber-200 hover:bg-amber-100',
};

const ROOM_ACTION_IDLE: Record<RoomActionTone, string> = {
  neutral: 'text-slate-500 hover:bg-slate-100 hover:text-slate-700',
  brand: 'text-slate-500 hover:bg-slate-100 hover:text-slate-700',
  danger: 'text-red-600 hover:bg-red-50',
  warn: 'text-amber-700 hover:bg-amber-50',
};

/** 房内胶囊操作条：一排独立胶囊按钮，主操作实心/描边，次要操作纯文字胶囊。 */
export const RoomActionBar: React.FC<{
  items: Array<RoomActionItem | null | false | undefined>;
  label?: string;
}> = ({ items, label = '房间操作' }) => {
  const reduceMotion = useReducedMotion();
  const visible = items.filter((item): item is RoomActionItem => Boolean(item));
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

export interface ShareLinkCardProps {
  shareLink: string | null;
  isViewerSession: boolean;
  linkUsable: boolean;
  copied: boolean;
  copyShareLink: () => void;
  shareLinkToApps: () => void;
  showShareMeta: boolean;
  viewerWaitingForShare: boolean;
  viewerSharePaused: boolean;
  shareRoomExpired: boolean;
  isShareLive: boolean;
  hasBeenReady: boolean;
  shareRoomRenewalWarning: boolean;
  shareRoomRetrySeconds: number | null;
  startScreenShare: () => void;
}

/** 实时链接条：未开始 / 共享中 / 观看三态常驻，副文案与操作按钮随状态变化。 */
export const ShareLinkCard: React.FC<ShareLinkCardProps> = ({
  shareLink,
  isViewerSession,
  linkUsable,
  copied,
  copyShareLink,
  shareLinkToApps,
  showShareMeta,
  viewerWaitingForShare,
  viewerSharePaused,
  shareRoomExpired,
  isShareLive,
  hasBeenReady,
  shareRoomRenewalWarning,
  shareRoomRetrySeconds,
  startScreenShare,
}) => {
  if (!shareLink) return null;

  return (
    <div className="mb-3 rounded-control border border-slate-200/80 bg-slate-50/70 p-1.5">
      <div className="flex items-center gap-2">
        <span
          className={
            'flex h-8 w-8 shrink-0 items-center justify-center rounded-control ring-1 ' +
            (isViewerSession ? 'bg-white text-slate-500 ring-slate-200/70' : 'bg-white text-brand-600 ring-brand-100')
          }
          aria-hidden="true"
        >
          {isViewerSession ? <Link2 size={14} /> : <UserPlus size={14} />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">实时链接</span>
            {!isViewerSession && <span className="text-[10px] font-medium text-brand-600">邀请观众</span>}
          </div>
          <a
            href={shareLink}
            target="_blank"
            rel="noopener noreferrer"
            aria-disabled={!linkUsable}
            tabIndex={linkUsable ? undefined : -1}
            className={
              'mt-0.5 block truncate rounded-sm font-mono text-[12px] leading-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300 ' +
              (linkUsable ? 'text-slate-600 hover:text-brand-700 hover:underline' : 'text-slate-400 pointer-events-none')
            }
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
          className={
            'inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-full border px-2.5 text-[12px] font-medium transition-[color,background-color,border-color,transform] motion-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300 motion-safe:active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100 ' +
            (copied
              ? 'border-green-200 bg-green-50 text-green-700'
              : 'border-slate-200 bg-white text-slate-700 hover:border-brand-200 hover:bg-brand-50 hover:text-brand-700')
          }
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
  );
};
