import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Headphones, MessageCircle, Mic, MicOff, PhoneOff, Send, Volume2 } from 'lucide-react';
import type { RoomVoiceApi } from '../../services/voice/useRoomVoice';
import { describeVoiceStatus } from '../../services/voice/voiceCore';
import type { LocalProfile } from '../../services/profile/localProfile';
import type { DisplayProfile } from '../../services/screenShare/peerProfile';
import WakeSlider from './WakeSlider';

export interface ChatPanelMessage {
  id: string;
  fromPeerId: string;
  ts: number;
  text: string;
}

export interface ChatPanelProps {
  /** sender=共享端；viewer=观看端。两端都用页面内嵌白卡，不再做悬浮玻璃层。 */
  role: 'sender' | 'viewer';
  connected: boolean;
  messages: ChatPanelMessage[];
  onSend: (text: string) => void;
  /** 面板已挂载但连接还没起来时给一句说明。 */
  connectingHint?: string;
  /** 房间语音：与聊天同卡，语音页接真实麦克风控件。 */
  voice?: RoomVoiceApi;
  /** 本端真实 peer id（来自 conn.peer），用于判断「我的」消息。 */
  localPeerId?: string | null;
  /** 本机身份（昵称 + 头像）；缺省时回退「我」。 */
  localProfile?: LocalProfile;
  /** 房间内其它成员身份，键为真实 peerId。 */
  peerProfiles?: Record<string, DisplayProfile>;
  /**
   * card=页面里自带外框的白卡（默认）；bare=外面已经有抽屉等外壳，只保留内部结构，
   * 去掉圆角/描边/阴影与 384px 最小高度。
   */
  chrome?: 'card' | 'bare';
  /** 初始激活的 tab，默认 chat；主要供深链/测试直接渲染语音页。 */
  initialTab?: 'chat' | 'voice';
  className?: string;
}

export const formatClock = (ts: number): string => {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '';
  const h = date.getHours();
  const m = date.getMinutes();
  return `${h < 10 ? `0${h}` : h}:${m < 10 ? `0${m}` : m}`;
};

/** 抽出输入处理，组件只负责绑定，便于在 Node 里直接测试。 */
export const submitChatDraft = (
  draft: string,
  onSend: (text: string) => void,
  setDraft: (text: string) => void
): void => {
  if (draft.trim().length === 0) return;
  onSend(draft);
  setDraft('');
};

/** 空草稿或通道不可写时，发送按钮必须保持禁用（不静默吞消息）。 */
export const isChatSendDisabled = (canCompose: boolean, draft: string): boolean =>
  !canCompose || draft.trim().length === 0;

export const handleDraftChange = (
  setDraft: (text: string) => void,
  event: React.ChangeEvent<HTMLInputElement>
): void => {
  setDraft(event.target.value);
};

export const handleDraftKeyDown = (
  draft: string,
  onSend: (text: string) => void,
  setDraft: (text: string) => void,
  event: React.KeyboardEvent<HTMLInputElement>
): void => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    // 中文/日文/韩文输入法确认候选词的 Enter 不应触发发送：
    // isComposing 覆盖主流内核，keyCode 229 兜底 Safari 的事件顺序问题。
    if (event.nativeEvent?.isComposing || event.keyCode === 229) {
      return;
    }
    submitChatDraft(draft, onSend, setDraft);
  }
};

export interface ResolvedAuthor {
  mine: boolean;
  name: string;
  avatar: string;
}

/**
 * 解析一条消息的展示身份。
 * - 本端：fromPeerId === 本端真实 peerId → 用本机昵称/头像，缺省「我」。
 * - 远端：优先用房间内交换到的身份；没有则回退「房主/观众」。
 * 身份只用于显示，聊天去重/限流仍由 chatCore 以真实 conn.peer 处理。
 */
export const resolveAuthor = (
  fromPeerId: string,
  localPeerId: string | null,
  localProfile: LocalProfile | undefined,
  peerProfiles: Record<string, DisplayProfile> | undefined,
  isViewer: boolean,
): ResolvedAuthor => {
  const mine = Boolean(localPeerId) && fromPeerId === localPeerId;
  if (mine) {
    const name = localProfile?.name?.trim() || '我';
    return { mine: true, name, avatar: localProfile?.avatar || name.slice(0, 1) };
  }
  const peer = peerProfiles?.[fromPeerId];
  const peerName = peer?.name?.trim();
  if (peerName) {
    return { mine: false, name: peerName, avatar: peer?.avatar || peerName.slice(0, 1) };
  }
  // 旧房主不会广播身份帧：观看端只连房主，回退「房主」仍然准确；
  // 发送端可能同时有多条真实 conn.peer，必须退化成可区分的短 peerId，不能全叫「观众」。
  const fallback = isViewer ? '房主' : `观众-${fromPeerId.slice(-4) || '未知'}`;
  return { mine: false, name: fallback, avatar: fallback.slice(0, 1) };
};

export const MemberRow: React.FC<{ avatar: string; name: string; isSelf?: boolean; state?: string; active?: boolean }> = ({
  avatar,
  name,
  isSelf,
  state,
  active,
}) => (
  <div className={`flex items-center gap-2.5 rounded-control border px-3 py-[3px] transition-colors ${active ? 'border-[#bfdbfe] bg-brand-50' : 'border-slate-100 bg-[#f6f8fb]'}`}>
    <span
      aria-hidden="true"
      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-white text-sm ring-1 ring-slate-100"
    >
      {avatar}
    </span>
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-1.5">
        <span className="min-w-0 max-w-40 truncate text-[13px] font-bold text-slate-700">{name}</span>
        {isSelf && (
          <span className="rounded-full bg-brand-50 px-1.5 py-0.5 text-[10.5px] font-bold text-brand-600">你</span>
        )}
      </div>
      {state && <p className={`mt-0.5 truncate text-[11px] ${active ? 'font-semibold text-green-600' : 'text-slate-500'}`}>{state}</p>}
    </div>
    {active && (
      <span className="inline-flex h-4 shrink-0 items-end gap-0.5" aria-hidden="true">
        <span className="h-2 w-[3px] rounded-full bg-green-500" />
        <span className="h-4 w-[3px] rounded-full bg-green-500" />
        <span className="h-3 w-[3px] rounded-full bg-green-500" />
      </span>
    )}
  </div>
);

/** 音量浮层宽度（px），定位夹取与渲染共用同一常量。 */
export const VOLUME_POPOVER_WIDTH = 250;

const TAB_ORDER = ['chat', 'voice'] as const;
type ChatTab = (typeof TAB_ORDER)[number];

export interface VolumePopoverLayoutInput {
  buttonRect: { left: number; width: number; top: number };
  viewportWidth: number;
  viewportHeight: number;
  popoverWidth?: number;
  gap?: number;
  margin?: number;
}

export interface VolumePopoverLayout {
  left: number;
  bottom: number;
}

/**
 * 浮层锚定在音量按钮正上方：水平居中并夹在视口内（留 margin），底边距按钮顶部 gap。
 * 独立成纯函数，便于在 Node 里直接测边界夹取，无需 DOM 事件。
 */
export const resolveVolumePopoverLayout = (input: VolumePopoverLayoutInput): VolumePopoverLayout => {
  const {
    buttonRect,
    viewportWidth,
    viewportHeight,
    popoverWidth = VOLUME_POPOVER_WIDTH,
    gap = 8,
    margin = 8,
  } = input;
  const centered = buttonRect.left + buttonRect.width / 2 - popoverWidth / 2;
  const maxLeft = Math.max(margin, viewportWidth - popoverWidth - margin);
  const left = Math.min(Math.max(margin, centered), maxLeft);
  const bottom = viewportHeight - buttonRect.top + gap;
  return { left, bottom };
};

/** 两条音量滑块的共同几何/配色（height32 restHeight6 gap3 bars26 品牌蓝），与旧常驻卡一致。 */
const VOLUME_SLIDER_PROPS = {
  min: 0,
  max: 200,
  step: 10,
  showValue: false as const,
  formatValue: (value: number) => `${value}%`,
  fillColor: 'var(--color-brand-600)',
  crestColor: 'var(--color-brand-400)',
  trackColor: '#e7edf7',
  height: 32,
  restHeight: 6,
  gap: 3,
  bars: 26,
};

/**
 * 音量浮层的 Escape 处理：只认 Escape，先 preventDefault 再关闭。
 * 该处理以捕获阶段注册（见 ChatPanel 的 effect），会先于 InteractionDrawer 的 document
 * 冒泡监听执行；抽屉据此判断 defaultPrevented 后跳过关闭，避免一次 Escape 连带关掉手机抽屉。
 */
export const handleVolumePopoverKeyDown = (
  event: Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'preventDefault'>,
  close: () => void,
): boolean => {
  if (event.key !== 'Escape') return false;
  event.preventDefault();
  close();
  return true;
};

export interface VolumePopoverProps {
  voice: RoomVoiceApi;
  left: number;
  bottom: number;
  reduceMotion: boolean;
}

/**
 * 音量浮层：portal 到 body、fixed 定位，向上弹在音量按钮上方，避免被抽屉/面板的
 * overflow 裁掉。进/出场用 motion，prefers-reduced-motion 时只切透明度不做位移。
 */
export const VolumePopover = React.forwardRef<HTMLDivElement, VolumePopoverProps>(function VolumePopover(
  { voice, left, bottom, reduceMotion },
  ref,
) {
  const enter = reduceMotion ? { opacity: 0 } : { opacity: 0, y: 4 };
  const rest = reduceMotion ? { opacity: 1 } : { opacity: 1, y: 0 };
  const leave = reduceMotion
    ? { opacity: 0, transition: { duration: 0.1 } }
    : { opacity: 0, y: 4, transition: { duration: 0.1 } };
  return (
    <motion.div
      ref={ref}
      role="dialog"
      aria-label="音量设置"
      data-volume-portal=""
      initial={enter}
      animate={rest}
      exit={leave}
      transition={{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
      style={{ position: 'fixed', left, bottom, width: VOLUME_POPOVER_WIDTH, zIndex: 60 }}
      className="rounded-[14px] border border-slate-100 bg-white p-3 shadow-[0_12px_32px_-12px_rgba(15,23,42,0.18)]"
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex flex-col gap-3">
        <div>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-slate-500">
              <Mic size={14} className="text-slate-400" aria-hidden="true" />
              我的麦克风音量
            </span>
            <span className="text-xs font-semibold tabular-nums text-slate-600">{voice.micVolume}%</span>
          </div>
          <WakeSlider
            {...VOLUME_SLIDER_PROPS}
            value={voice.micVolume}
            onChange={(value) => voice.setMicVolume(value)}
            ariaLabel="我的麦克风音量"
          />
        </div>
        <div>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-slate-500">
              <Volume2 size={14} className="text-slate-400" aria-hidden="true" />
              对方音量
            </span>
            <span className="text-xs font-semibold tabular-nums text-slate-600">{voice.volume}%</span>
          </div>
          <WakeSlider
            {...VOLUME_SLIDER_PROPS}
            value={voice.volume}
            onChange={(value) => voice.setVolume(value)}
            ariaLabel="对方音量"
          />
        </div>
      </div>
    </motion.div>
  );
});

/**
 * 右侧「互动」卡：默认不在页面里，由主卡上的「互动」按钮展开。
 * 参考设计稿把聊天与语音放在同一列，用顶部 tab 切换；语音页把音量滑块收进底部图标条弹出的浮层。
 */
export const ChatPanel: React.FC<ChatPanelProps> = ({
  role,
  connected,
  messages,
  onSend,
  connectingHint,
  voice,
  localPeerId = null,
  localProfile,
  peerProfiles,
  chrome = 'card',
  initialTab = 'chat',
  className = '',
}) => {
  const [draft, setDraft] = useState('');
  // 聊天是主入口：默认落在「聊天」，语音始终需要用户主动点「加入语音」。
  const [activeTab, setActiveTab] = useState<'chat' | 'voice'>(initialTab ?? 'chat');
  // tab 与 panel 的配对 id 用 useId 生成：演示台会同时挂载两份 App，写死 id 会重复。
  const tabIdBase = useId().replace(/:/g, '');
  const chatTabId = `${tabIdBase}-chat-tab`;
  const voiceTabId = `${tabIdBase}-voice-tab`;
  const chatPanelId = `${tabIdBase}-chat-panel`;
  const voicePanelId = `${tabIdBase}-voice-panel`;
  const tabRefs = useRef<Record<ChatTab, HTMLButtonElement | null>>({ chat: null, voice: null });

  // WAI-ARIA tabs 模式：左右方向键循环切换，Home/End 跳首尾，焦点跟随激活项。
  const selectTab = useCallback((next: ChatTab) => {
    setActiveTab(next);
    tabRefs.current[next]?.focus();
  }, []);

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const index = TAB_ORDER.indexOf(activeTab);
    let next: ChatTab | null = null;
    if (event.key === 'ArrowRight') next = TAB_ORDER[(index + 1) % TAB_ORDER.length]!;
    else if (event.key === 'ArrowLeft') next = TAB_ORDER[(index - 1 + TAB_ORDER.length) % TAB_ORDER.length]!;
    else if (event.key === 'Home') next = TAB_ORDER[0];
    else if (event.key === 'End') next = TAB_ORDER[TAB_ORDER.length - 1]!;
    if (!next) return;
    event.preventDefault();
    selectTab(next);
  };
  const listRef = useRef<HTMLDivElement | null>(null);
  const reduceMotion = useReducedMotion();

  // 底部音量浮层：只在需要时挂载（关闭即卸载 DOM），定位由音量按钮的 rect 现算。
  const [volumeOpen, setVolumeOpen] = useState(false);
  const [volumePos, setVolumePos] = useState<VolumePopoverLayout | null>(null);
  const volumeButtonRef = useRef<HTMLButtonElement | null>(null);
  const volumePopoverRef = useRef<HTMLDivElement | null>(null);

  const openVolume = useCallback(() => {
    const button = volumeButtonRef.current;
    if (!button) return;
    const rect = button.getBoundingClientRect();
    setVolumePos(
      resolveVolumePopoverLayout({
        buttonRect: { left: rect.left, width: rect.width, top: rect.top },
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      }),
    );
    setVolumeOpen(true);
  }, []);

  const closeVolume = useCallback((restoreFocus: boolean) => {
    setVolumeOpen(false);
    if (restoreFocus) volumeButtonRef.current?.focus({ preventScroll: true });
  }, []);

  // 打开时：点外部关闭、Esc 关闭并还焦，且把焦点送进第一个可交互元素（麦克风滑块）。
  useEffect(() => {
    if (!volumeOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (volumePopoverRef.current?.contains(target)) return;
      if (volumeButtonRef.current?.contains(target)) return;
      closeVolume(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      handleVolumePopoverKeyDown(event, () => closeVolume(true));
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    // 捕获阶段监听：先于 InteractionDrawer 的 document 冒泡监听处理 Escape，
    // 通过 preventDefault 让抽屉看到 defaultPrevented 后不再连带关闭。
    document.addEventListener('keydown', handleKeyDown, true);
    volumePopoverRef.current?.querySelector<HTMLElement>('[role="slider"]')?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [volumeOpen, closeVolume]);

  // 切 tab / 离开语音时收起浮层，避免下次回来沿用旧坐标复现。
  useEffect(() => {
    setVolumeOpen(false);
  }, [activeTab, voice?.joined]);
  const isViewer = role === 'viewer';
  // 房主即使还没有观众（没有 open 的 room 连接）也能先留言：消息先写本地历史，
  // 观众加入时由房主的聊天历史快照补齐。观看端仍然只有连通后才能发。
  const canCompose = connected || !isViewer;
  // 「N 人在房间」按当前在线人数算：自己 + peerProfiles 里除自己外的成员。
  const roomMemberCount = 1 + Object.keys(peerProfiles ?? {}).filter((peerId) => peerId !== localPeerId).length;

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: reduceMotion ? 'auto' : 'smooth' });
  }, [messages, activeTab, reduceMotion]);

  return (
    <aside
      id="room-chat-panel"
      className={`flex h-full flex-col overflow-hidden bg-white ${
        chrome === 'bare' ? 'min-h-0' : 'min-h-96 rounded-card border border-slate-100 shadow-card transition-colors'
      } ${className}`}
      aria-label="房间聊天"
    >
      <div className="flex items-start gap-2 border-b border-slate-100 px-4 py-3.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <p className="text-[15px] font-extrabold tracking-tight text-slate-800">互动</p>
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500">
              <span className={`h-1.5 w-1.5 rounded-full ${connected ? 'bg-green-500' : 'bg-amber-400'}`} />
              {connected ? '已连接' : isViewer ? '连接中' : '等待观众'}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-slate-500">{roomMemberCount} 人在房间</p>
        </div>
      </div>

      <div className="mx-3.5 mt-3 flex gap-1.5 rounded-full bg-brand-50 p-1.5" role="tablist" aria-label="互动类型">
        <button
          type="button"
          role="tab"
          id={chatTabId}
          aria-controls={chatPanelId}
          aria-selected={activeTab === 'chat'}
          tabIndex={activeTab === 'chat' ? 0 : -1}
          ref={(element) => {
            tabRefs.current.chat = element;
          }}
          onKeyDown={handleTabKeyDown}
          onClick={() => setActiveTab('chat')}
          className={`inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-full text-xs font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300 ${
            activeTab === 'chat' ? 'bg-white text-brand-600 shadow-sm' : 'text-slate-500 hover:bg-white/60'
          }`}
        >
          <MessageCircle size={13} />
          聊天
          <span className={`inline-flex min-w-4 items-center justify-center rounded-full px-1.5 py-0.5 text-[10.5px] leading-none ${
            activeTab === 'chat' ? 'bg-brand-600 text-white' : 'bg-white text-slate-500 ring-1 ring-slate-200'
          }`}>
            {messages.length}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          id={voiceTabId}
          aria-controls={voicePanelId}
          aria-selected={activeTab === 'voice'}
          tabIndex={activeTab === 'voice' ? 0 : -1}
          ref={(element) => {
            tabRefs.current.voice = element;
          }}
          onKeyDown={handleTabKeyDown}
          onClick={() => setActiveTab('voice')}
          className={`inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-full text-xs font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300 ${
            activeTab === 'voice' ? 'bg-white text-brand-600 shadow-sm' : 'text-slate-500 hover:bg-white/60'
          }`}
        >
          <Headphones size={13} />
          语音
          <span className={`rounded-full px-1.5 py-0.5 text-[10.5px] font-bold leading-none ${
            activeTab === 'voice' ? 'bg-brand-600 text-white' : 'bg-white text-slate-500 ring-1 ring-slate-200'
          }`}>
            {voice?.joined ? (voice.muted ? '静音' : '通话中') : '未加入'}
          </span>
        </button>
      </div>

      {activeTab === 'chat' ? (
        <>
          <div ref={listRef} id={chatPanelId} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3" role="tabpanel" aria-labelledby={chatTabId}>
            {isViewer && messages.length > 0 && (
              <div className="flex justify-center">
                <span className="rounded-full bg-slate-100 px-3 py-1 text-[11.5px] font-medium text-slate-500">加入前的消息</span>
              </div>
            )}
            {messages.length === 0 ? (
              <div className="flex h-full min-h-48 flex-col items-center justify-center gap-2 px-6 text-center">
                <div className="mb-1 inline-flex h-14 w-14 items-center justify-center rounded-full bg-brand-50 text-brand-600/70">
                  <MessageCircle size={22} />
                </div>
                <p className="text-sm font-bold text-slate-700">{canCompose ? '还没有消息' : '聊天尚未连接'}</p>
                <p className="max-w-52 text-xs leading-relaxed text-slate-500">
                  {canCompose ? '在下方输入框发第一条消息，对方即可收到。' : connectingHint ?? '连接建立后即可发送消息。'}
                </p>
              </div>
            ) : (
              messages.map((message) => {
                const { mine, name: authorLabel, avatar } = resolveAuthor(
                  message.fromPeerId,
                  localPeerId,
                  localProfile,
                  peerProfiles,
                  isViewer,
                );
                const avatarTone = mine ? 'bg-brand-600 text-white' : 'bg-slate-100 text-slate-700';
                return (
                  <div key={message.id} className={`[content-visibility:auto] [contain-intrinsic-size:auto_64px] flex animate-pop-in items-start gap-2 ${mine ? 'flex-row-reverse' : ''}`}>
                    <span
                      aria-hidden="true"
                      className={`mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${avatarTone}`}
                    >
                      {avatar}
                    </span>
                    <div className={`min-w-0 max-w-chat-bubble ${mine ? 'text-right' : 'text-left'}`}>
                      <div className={`flex items-center gap-1.5 px-1 text-[11px] text-slate-500 ${mine ? 'justify-end' : ''}`}>
                        <span className="max-w-40 truncate font-medium">{authorLabel}</span>
                        {mine && (
                          <span className="rounded-full bg-brand-50 px-1.5 py-0.5 text-[10px] font-bold text-brand-600">你</span>
                        )}
                        <span className="tabular-nums">{formatClock(message.ts)}</span>
                      </div>
                      <div
                        className={`mt-1 w-fit whitespace-pre-wrap break-words px-3.5 py-2.5 text-[13px] leading-[1.55] ${
                          mine
                            ? 'ml-auto rounded-2xl rounded-br-md bg-brand-600 text-white'
                            : 'rounded-2xl rounded-bl-md bg-[#f1f5f9] text-slate-800 shadow-[0_1px_2px_rgba(15,23,42,0.05)]'
                        }`}
                      >
                        {message.text}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="border-t border-slate-100 p-3">
            <div className="flex items-center gap-2 rounded-full border border-slate-200 bg-[#f6f8fb] p-1 pl-3.5 transition-all focus-within:border-brand-300 focus-within:bg-white focus-within:shadow-[0_0_0_3px_#eff6ff]">
              <input
                value={draft}
                onChange={handleDraftChange.bind(null, setDraft)}
                onKeyDown={handleDraftKeyDown.bind(null, draft, onSend, setDraft)}
                maxLength={2000}
                disabled={!canCompose}
                placeholder={canCompose ? '输入消息，回车发送' : '连接后即可聊天'}
                className="min-w-0 flex-1 bg-transparent py-2 text-[13px] text-slate-800 outline-none placeholder:text-slate-400 disabled:cursor-not-allowed disabled:opacity-60"
              />
              <button
                type="button"
                onClick={submitChatDraft.bind(null, draft, onSend, setDraft)}
                disabled={isChatSendDisabled(canCompose, draft)}
                aria-label="发送"
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand-600 p-0 leading-none text-white transition-colors hover:bg-brand-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-white disabled:hover:bg-slate-300"
              >
                <Send size={16} strokeWidth={2} />
              </button>
            </div>
          </div>
        </>
      ) : (
        <div id={voicePanelId} role="tabpanel" aria-labelledby={voiceTabId} className="flex min-h-0 flex-1 flex-col gap-2 px-3 py-2.5">
          <div className="flex shrink-0 items-center justify-between gap-2 px-1">
            <p className="text-[11px] font-bold uppercase tracking-[0.08em] text-slate-400">语音成员</p>
            <p className="truncate text-[11px] text-slate-400">
              {voice
                ? describeVoiceStatus({
                    joined: voice.joined,
                    muted: voice.muted,
                    remoteMemberCount: voice.remoteMemberCount,
                    error: voice.error,
                  })
                : '语音通道未接入'}
            </p>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto" aria-label="房间成员">
            <MemberRow
              avatar={localProfile?.avatar ?? '🙂'}
              name={localProfile?.name ?? '我'}
              isSelf
              state={voice?.joined ? (voice.muted ? '已静音' : '通话中') : '未加入语音'}
              active={Boolean(voice?.joined && !voice.muted)}
            />
            {Object.entries(peerProfiles ?? {}).filter(([peerId]) => peerId !== localPeerId).map(([peerId, peer]) => (
              <MemberRow key={peerId} avatar={peer.avatar} name={peer.name} state="房间成员" />
            ))}
          </div>

          {voice && voice.error && (
            <p role="alert" className="shrink-0 rounded-control bg-red-50 px-3 py-2 text-xs leading-relaxed text-red-700">
              {voice.error}
            </p>
          )}

          <div className="mt-auto shrink-0">
            {!voice?.joined ? (
              <button
                type="button"
                onClick={() => void voice?.joinVoice()}
                disabled={!voice}
                className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-full bg-brand-600 px-4 text-sm font-semibold text-white transition-colors hover:bg-brand-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Mic size={16} />
                加入语音
              </button>
            ) : (
              <>
                <div className="flex items-center justify-center gap-3 py-2">
                  <button
                    ref={volumeButtonRef}
                    type="button"
                    aria-label="音量设置"
                    title="音量设置"
                    aria-haspopup="dialog"
                    aria-expanded={volumeOpen}
                    onClick={() => (volumeOpen ? closeVolume(false) : openVolume())}
                    className="inline-flex h-10 w-10 items-center justify-center rounded-full text-slate-600 transition-colors hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300"
                  >
                    <Volume2 size={18} />
                  </button>
                  <button
                    type="button"
                    aria-label={voice.muted ? '取消静音' : '静音'}
                    title={voice.muted ? '取消静音' : '静音'}
                    aria-pressed={voice.muted}
                    onClick={() => void voice.toggleMute()}
                    className="inline-flex h-10 w-10 items-center justify-center rounded-full text-slate-600 transition-colors hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-300"
                  >
                    {voice.muted ? <MicOff size={18} /> : <Mic size={18} />}
                  </button>
                  <button
                    type="button"
                    aria-label="离开语音"
                    title="离开语音"
                    onClick={voice.leaveVoice}
                    className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-red-100 bg-red-50 text-red-600 transition-colors hover:bg-red-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-200"
                  >
                    <PhoneOff size={18} />
                  </button>
                </div>
                {typeof document !== 'undefined'
                  ? createPortal(
                      <AnimatePresence>
                        {volumeOpen && volumePos ? (
                          <VolumePopover
                            key="volume-popover"
                            voice={voice}
                            left={volumePos.left}
                            bottom={volumePos.bottom}
                            reduceMotion={Boolean(reduceMotion)}
                            ref={volumePopoverRef}
                          />
                        ) : null}
                      </AnimatePresence>,
                      document.body,
                    )
                  : null}
              </>
            )}
          </div>
        </div>
      )}
    </aside>
  );
};
