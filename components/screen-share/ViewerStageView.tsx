import React, { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import * as Slider from '@radix-ui/react-slider';
import {
  Eye,
  Loader2,
  LogOut,
  Maximize,
  Minimize,
  MonitorOff,
  PictureInPicture,
  Play,
  RefreshCw,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { RoomActionBar, WindowStageSkeleton } from './ShareStagePrimitives';

export type ViewerStageStep = 'fetching_ice' | 'connecting_signaling' | 'connecting_media' | 'waiting_stream' | '';

export interface ViewerStageViewProps {
  isConnecting: boolean;
  viewerConnectingStage: ViewerStageStep;
  viewerStageSteps: readonly ViewerStageStep[];
  viewerStageIndex: number;
  cancelConnecting: () => void;
  viewerConnectionError: boolean;
  error: string | null;
  roomRetained: boolean;
  retryConnection: () => void;
  dismissConnectionError: () => void;
  viewerRetrySeconds: number | null;
  viewerSharePaused: boolean;
  viewerReconnecting: boolean;
  viewerWaitingForShare: boolean;
  isViewing: boolean;
  slotActiveIsOther: boolean;
  reduceMotion: boolean | null;
  pipSupported: boolean;
  qualityLabels: Record<'high' | 'medium' | 'low', string>;
  remoteQuality: 'high' | 'medium' | 'low';
  viewerVideoRef: (video: HTMLVideoElement | null) => void;
  needsPlayClick: boolean;
  onViewerPlayClick: () => void;
  leaveLabel: string;
  startScreenShare: () => void;
  onOpenEndConfirm: () => void;
  shareLinkCard: React.ReactNode;
}

/** 观众侧全部状态视图：四段建连进度、断连终态、等待/暂停占位与实时观看播放器。 */
export const ViewerStageView: React.FC<ViewerStageViewProps> = ({
  isConnecting,
  viewerConnectingStage,
  viewerStageSteps,
  viewerStageIndex,
  cancelConnecting,
  viewerConnectionError,
  error,
  roomRetained,
  retryConnection,
  dismissConnectionError,
  viewerRetrySeconds,
  viewerSharePaused,
  viewerReconnecting,
  viewerWaitingForShare,
  isViewing,
  slotActiveIsOther,
  reduceMotion,
  pipSupported,
  qualityLabels,
  remoteQuality,
  viewerVideoRef,
  needsPlayClick,
  onViewerPlayClick,
  leaveLabel,
  startScreenShare,
  onOpenEndConfirm,
  shareLinkCard,
}) => {
  const viewerContainerRef = useRef<HTMLDivElement | null>(null);
  const viewerElRef = useRef<HTMLVideoElement | null>(null);
  const hideControlsTimerRef = useRef<number | null>(null);
  const [viewerMuted, setViewerMuted] = useState(false);
  const [viewerVolume, setViewerVolume] = useState(100);
  const [viewerFullscreen, setViewerFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [viewerPip, setViewerPip] = useState(false);

  const attachViewerVideo = useCallback(
    (element: HTMLVideoElement | null) => {
      viewerElRef.current = element;
      viewerVideoRef(element);
    },
    [viewerVideoRef],
  );

  const syncViewerState = useCallback(() => {
    const element = viewerElRef.current;
    if (!element) return;
    setViewerMuted(element.muted);
    setViewerVolume(Math.round(element.volume * 100));
    if (element.paused) setControlsVisible(true);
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
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      if (hideControlsTimerRef.current !== null) window.clearTimeout(hideControlsTimerRef.current);
    };
  }, []);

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
    [revealControls],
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
      // 浏览器拒绝时保持原状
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
    (element as HTMLVideoElement & { webkitEnterFullscreen?: () => void }).webkitEnterFullscreen?.();
  }, []);

  return (
    <>
      {isConnecting && (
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
          <div className="flex items-center gap-2" aria-hidden="true">
            {viewerStageSteps.map((step, index) => {
              const done = viewerStageIndex >= 0 && index < viewerStageIndex;
              const active = index === viewerStageIndex;
              return (
                <span
                  key={step}
                  className={`h-1.5 rounded-full transition-width motion-base ${
                    active ? 'w-7 bg-brand-500' : done ? 'w-3.5 bg-brand-300' : 'w-3.5 bg-slate-200'
                  }`}
                />
              );
            })}
          </div>
        </div>
      )}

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
              aria-describedby={typeof viewerRetrySeconds === 'number' ? 'viewer-retry-cooldown-hint' : undefined}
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
            <span className="mt-3 text-xs tabular-nums text-slate-500" aria-hidden="true">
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

            <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-end gap-2 p-3">
              <span className="inline-flex items-center gap-1 rounded-full bg-black/45 px-2.5 py-1 text-xs font-medium tabular-nums text-slate-200 ring-1 ring-white/10">
                画质 {qualityLabels[remoteQuality]}
              </span>
            </div>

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

          {!slotActiveIsOther && (
            <RoomActionBar
              items={[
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
      )}
    </>
  );
};
