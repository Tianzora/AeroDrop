import React, { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  AlertTriangle,
  LogOut,
  Maximize,
  Minimize,
  Monitor,
  MonitorUp,
  PictureInPicture,
  Play,
  StopCircle,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { RoomActionBar, ShareModePills, WindowStageSkeleton } from './ShareStagePrimitives';

export interface SharerStageViewProps {
  sharerFailure: { reason: 'signaling_failed'; message: string; hadShareLink: boolean } | null;
  dismissSharerFailure: () => void;
  shareRoomRetrySeconds: number | null;
  isSharing: boolean;
  sharePaused: boolean;
  linkUsable: boolean;
  reduceMotion: boolean | null;
  pipSupported: boolean;
  viewerCount: number;
  qualityLabels: Record<'high' | 'medium' | 'low', string>;
  qualityLevel: 'high' | 'medium' | 'low';
  sharerVideoRef: React.RefObject<HTMLVideoElement | null>;
  slotIdle: boolean;
  viewerConnectionError: boolean;
  viewerWaitingForShare: boolean;
  viewerSharePaused: boolean;
  slotActiveIsOther: boolean;
  targetSharerId: string | null;
  roomRetained: boolean;
  inRoomShell: boolean;
  leaveLabel: string;
  changeScreenSource: () => void;
  startScreenShare: () => void;
  stopScreenShare: () => void;
  onResumeShare?: () => void;
  onOpenEndConfirm: () => void;
  shareLinkCard: React.ReactNode;
}

/** 房主 / 未进房共享侧视图：信令终态卡、共享预览舞台、房间空闲态与未进房空态。 */
export const SharerStageView: React.FC<SharerStageViewProps> = ({
  sharerFailure,
  dismissSharerFailure,
  shareRoomRetrySeconds,
  isSharing,
  sharePaused,
  linkUsable,
  reduceMotion,
  pipSupported,
  viewerCount,
  qualityLabels,
  qualityLevel,
  sharerVideoRef,
  slotIdle,
  viewerConnectionError,
  viewerWaitingForShare,
  viewerSharePaused,
  slotActiveIsOther,
  targetSharerId,
  roomRetained,
  inRoomShell,
  leaveLabel,
  changeScreenSource,
  startScreenShare,
  stopScreenShare,
  onResumeShare,
  onOpenEndConfirm,
  shareLinkCard,
}) => {
  const sharerContainerRef = useRef<HTMLDivElement | null>(null);
  const [sharerPreviewMuted, setSharerPreviewMuted] = useState(true);
  const [sharerPip, setSharerPip] = useState(false);
  const [sharerFullscreen, setSharerFullscreen] = useState(false);

  useEffect(() => {
    const handleFullscreenChange = () => {
      setSharerFullscreen(document.fullscreenElement === sharerContainerRef.current);
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
    };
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
    (element as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null)?.webkitEnterFullscreen?.();
  }, [sharerVideoRef]);

  return (
    <>
      {sharerFailure && !isSharing && (
        <div className="mb-4 rounded-card border border-red-200 bg-red-50 p-4">
          <div role="alert" aria-live="assertive">
            <div className="flex items-start gap-3">
              <AlertTriangle size={20} className="mt-0.5 shrink-0 text-red-500" />
              <div className="min-w-0">
                <p className="text-sm font-semibold text-red-700">
                  {sharerFailure.hadShareLink ? '共享已中断' : '未能开始共享'}
                </p>
                <p className="mt-1 break-words text-sm text-red-700/90">{sharerFailure.message}</p>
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
                onClick: onOpenEndConfirm,
                tone: 'danger',
              },
            ]}
          />
        </>
      )}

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
              <p className="mt-2 max-w-sm text-sm text-slate-500">
                把当前屏幕分享给其他设备，对方打开链接即可观看。
              </p>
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
              onClick: onOpenEndConfirm,
              tone: 'danger',
            },
          ]}
        />
      )}
    </>
  );
};
