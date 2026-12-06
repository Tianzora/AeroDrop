import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useDragControls, useReducedMotion, type Variants } from 'motion/react';

/** 窄屏抽屉的断点：与 Tailwind 的 sm（640）一致，<640 用底部抽屉。 */
export const MOBILE_DRAWER_MAX_WIDTH = 639;
const MOBILE_DRAWER_QUERY = `(max-width: ${MOBILE_DRAWER_MAX_WIDTH}px)`;

/**
 * 互动面板布局三选一：
 * - drawer：窄屏（<640）底部抽屉，不参与卡片文档流，避免把页面撑长。
 * - floating：桌面 >1260 且右侧放得下，贴在共享卡右缘的浮层（原有行为）。
 * - inline：其余宽度沿用卡内堆叠（原有行为）；demo 的 inline 覆盖仍然优先。
 */
export type InteractionPanelLayout = 'drawer' | 'inline' | 'floating';

export const resolveInteractionPanelLayout = (
  mode: 'floating' | 'inline',
  isMobileViewport: boolean,
  hasFloatingRect: boolean,
): InteractionPanelLayout => {
  if (mode === 'inline') return 'inline';
  if (isMobileViewport) return 'drawer';
  return hasFloatingRect ? 'floating' : 'inline';
};

const subscribeMobileViewport = (onChange: () => void): (() => void) => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(MOBILE_DRAWER_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
};

const getMobileViewportSnapshot = (): boolean =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(MOBILE_DRAWER_QUERY).matches
    : false;

/** 首帧就按真实视口选布局，避免先渲染 inline 再跳到抽屉。SSR/静态渲染回退桌面。 */
export const useIsMobileInteractionViewport = (): boolean =>
  useSyncExternalStore(subscribeMobileViewport, getMobileViewportSnapshot, () => false);

/** 抽屉默认占视口 70%，键盘（visualViewport 收缩）时再收紧，输入框不被遮住。 */
export const DRAWER_HEIGHT_RATIO = 0.7;
const DRAWER_VIEWPORT_GAP = 8;
const DRAWER_MIN_HEIGHT = 240;
/** 下拉超过自身高度 25% 或甩速 >600 即关闭。 */
export const DRAWER_DISMISS_RATIO = 0.25;
export const DRAWER_DISMISS_VELOCITY = 600;

export interface DrawerMetrics {
  height: number;
  bottom: number;
}

/**
 * 抽屉高度与底偏移。键盘弹出时 iOS 的 layout viewport 不变、visualViewport 变矮并可能
 * 上移，所以底边要贴着 visualViewport 的底（bottom > 0），而不是布局视口的底。
 */
export const resolveDrawerMetrics = (input: {
  layoutViewportHeight: number;
  visualViewportHeight: number;
  visualViewportOffsetTop: number;
}): DrawerMetrics => {
  const { layoutViewportHeight, visualViewportHeight, visualViewportOffsetTop } = input;
  const visibleHeight = Math.max(0, visualViewportHeight);
  const bottom = Math.max(0, layoutViewportHeight - (visualViewportOffsetTop + visualViewportHeight));
  const height = Math.max(
    DRAWER_MIN_HEIGHT,
    Math.min(layoutViewportHeight * DRAWER_HEIGHT_RATIO, visibleHeight - DRAWER_VIEWPORT_GAP),
  );
  return { height: Math.round(height), bottom: Math.round(bottom) };
};

export const shouldDismissInteractionDrawer = (input: {
  offsetY: number;
  velocityY: number;
  height: number;
}): boolean =>
  input.offsetY > input.height * DRAWER_DISMISS_RATIO || input.velocityY > DRAWER_DISMISS_VELOCITY;

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** 音量浮层 portal 到 body，不在抽屉容器里；用这个稳定属性定位它。 */
export const VOLUME_PORTAL_SELECTOR = '[data-volume-portal]';
const VOLUME_TRIGGER_LABEL = '音量设置';

const isVolumeTrigger = (node: HTMLElement): boolean =>
  node.getAttribute('aria-label') === VOLUME_TRIGGER_LABEL ||
  node.getAttribute('title') === VOLUME_TRIGGER_LABEL;

/**
 * 把浮层里的可聚焦元素并入抽屉的 Tab 循环，按视觉顺序排在触发它的「音量设置」按钮之后；
 * 找不到触发按钮就追加到末尾。portalNodes 为空（浮层没开）时原样返回 base。
 */
export const mergePortalFocusables = <T,>(
  base: T[],
  portalNodes: T[],
  isTrigger: (node: T) => boolean,
): T[] => {
  if (portalNodes.length === 0) return base;
  const triggerIndex = base.findIndex(isTrigger);
  if (triggerIndex === -1) return [...base, ...portalNodes];
  return [...base.slice(0, triggerIndex + 1), ...portalNodes, ...base.slice(triggerIndex + 1)];
};

type FocusTarget = { focus: (options?: { preventScroll?: boolean }) => void };

/**
 * 抽屉完全接管 Tab：每次都 preventDefault，按我们自己算的顺序移动焦点。
 * 合并了浮层元素后，列表顺序（浮层插在触发按钮后）和浏览器默认 Tab 的 DOM 顺序不一致，
 * 只在「当前焦点 == 最后一项」时拦截会导致中间元素 Tab 直接跑出 dialog，所以这里统一自定目标。
 * - 列表为空：落回 dialog 本身。
 * - 当前焦点不在列表里：正向回第一项，反向落末项。
 * - 否则在列表内按 ±1 环绕。
 */
export const handleDrawerTabKeyDown = (
  event: Pick<KeyboardEvent, 'shiftKey' | 'preventDefault'>,
  list: FocusTarget[],
  current: FocusTarget | null,
  fallback: FocusTarget | null,
): void => {
  event.preventDefault();
  if (list.length === 0) {
    fallback?.focus({ preventScroll: true });
    return;
  }
  const index = current ? list.indexOf(current) : -1;
  const next =
    index === -1
      ? event.shiftKey
        ? list.length - 1
        : 0
      : (index + (event.shiftKey ? -1 : 1) + list.length) % list.length;
  list[next].focus({ preventScroll: true });
};

const collectFocusable = (container: HTMLElement | null): HTMLElement[] => {
  if (!container) return [];
  const base = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (node) => node.getClientRects().length > 0,
  );
  if (typeof document === 'undefined') return base;
  const portal = document.querySelector<HTMLElement>(VOLUME_PORTAL_SELECTOR);
  const portalNodes = portal
    ? Array.from(portal.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (node) => node.getClientRects().length > 0,
      )
    : [];
  return mergePortalFocusables(base, portalNodes, isVolumeTrigger);
};

const SLIDE_VARIANTS: Variants = {
  open: { y: 0, opacity: 1, transition: { duration: 0.28, ease: [0.22, 1, 0.36, 1] } },
  // 关闭更快（200ms ease-in），下拉手势结束后也走这条退出路径。
  closed: { y: '100%', opacity: 1, transition: { duration: 0.2, ease: [0.4, 0, 1, 1] } },
};

const FADE_VARIANTS: Variants = {
  open: { y: 0, opacity: 1, transition: { duration: 0.28, ease: [0.22, 1, 0.36, 1] } },
  closed: { y: 0, opacity: 0, transition: { duration: 0.2, ease: [0.4, 0, 1, 1] } },
};

const SCRIM_VARIANTS: Variants = {
  open: { opacity: 1, transition: { duration: 0.28 } },
  closed: { opacity: 0, transition: { duration: 0.2 } },
};

export interface InteractionDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 抽屉容器的 id，与「互动」按钮的 aria-controls 对应。 */
  id: string;
  /** 关闭后把焦点还给「互动」按钮。 */
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  children: React.ReactNode;
}

/**
 * 窄屏互动抽屉：遮罩 + 底部滑出面板，ESC / 点遮罩 / 下拉 25% 关闭。
 * 可访问性照 modal dialog 做：焦点移入并在关闭时归还、Tab 在面板内循环、
 * 背景 inert + 滚动锁定（关闭时恢复原值）；动效尊重 prefers-reduced-motion（只淡入淡出）。
 */
export const InteractionDrawer: React.FC<InteractionDrawerProps> = ({ open, onOpenChange, id, returnFocusRef, children }) => {
  const reduceMotion = useReducedMotion();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const dragControls = useDragControls();
  const [metrics, setMetrics] = useState<DrawerMetrics | null>(null);

  useLayoutEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const sync = () => {
      const viewport = window.visualViewport;
      setMetrics(
        resolveDrawerMetrics({
          layoutViewportHeight: window.innerHeight,
          visualViewportHeight: viewport?.height ?? window.innerHeight,
          visualViewportOffsetTop: viewport?.offsetTop ?? 0,
        }),
      );
    };
    sync();
    const viewport = window.visualViewport;
    viewport?.addEventListener('resize', sync);
    viewport?.addEventListener('scroll', sync);
    window.addEventListener('resize', sync);
    return () => {
      viewport?.removeEventListener('resize', sync);
      viewport?.removeEventListener('scroll', sync);
      window.removeEventListener('resize', sync);
    };
  }, [open]);

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const dialog = dialogRef.current;
    const root = document.getElementById('root');
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const body = document.body;
    const html = document.documentElement;
    const previous = {
      bodyOverflow: body.style.overflow,
      bodyPaddingRight: body.style.paddingRight,
      htmlOverflow: html.style.overflow,
    };
    // 滚动条占位：锁滚动时补回宽度，桌面打开抽屉页面不会横向跳一下。
    const scrollbarWidth = window.innerWidth - html.clientWidth;
    body.style.overflow = 'hidden';
    html.style.overflow = 'hidden';
    if (scrollbarWidth > 0) body.style.paddingRight = `${scrollbarWidth}px`;
    // 先移焦再 inert：反序会被浏览器判成「隐藏了仍有焦点的元素」而忽略 aria 隐藏。
    dialog?.focus({ preventScroll: true });
    root?.setAttribute('inert', '');

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // 音量浮层在捕获阶段已 preventDefault（详见 ChatPanel 的 handleVolumePopoverKeyDown），
        // 这里就不再连带关闭抽屉：一次 Escape 只关浮层，再按一次才关抽屉。
        if (event.defaultPrevented) return;
        event.preventDefault();
        onOpenChange(false);
        return;
      }
      if (event.key !== 'Tab') return;
      handleDrawerTabKeyDown(
        event,
        collectFocusable(dialog),
        document.activeElement as HTMLElement | null,
        dialog,
      );
    };
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      body.style.overflow = previous.bodyOverflow;
      body.style.paddingRight = previous.bodyPaddingRight;
      html.style.overflow = previous.htmlOverflow;
      root?.removeAttribute('inert');
      const target = returnFocusRef?.current ?? previousFocus;
      target?.focus({ preventScroll: true });
    };
    // returnFocusRef 是 ref 对象，引用稳定；onOpenChange 由父级 useCallback 固化。
  }, [open, onOpenChange, returnFocusRef]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          key="interaction-drawer-scrim"
          className="fixed inset-0 z-40 bg-slate-900/25"
          variants={SCRIM_VARIANTS}
          initial="closed"
          animate="open"
          exit="closed"
          onClick={() => onOpenChange(false)}
          aria-hidden="true"
        />
      )}
      {open && (
        <motion.div
          key="interaction-drawer-panel"
          ref={dialogRef}
          id={id}
          role="dialog"
          aria-modal="true"
          aria-label="互动"
          tabIndex={-1}
          className="fixed inset-x-0 bottom-0 z-50 flex flex-col overflow-hidden rounded-t-card border border-slate-100 bg-white shadow-[0_-16px_48px_-20px_rgba(15,23,42,0.35)] outline-none"
          style={{
            height: metrics ? `${metrics.height}px` : '70dvh',
            bottom: metrics ? `${metrics.bottom}px` : 0,
            paddingBottom: 'env(safe-area-inset-bottom)',
          }}
          variants={reduceMotion ? FADE_VARIANTS : SLIDE_VARIANTS}
          initial="closed"
          animate="open"
          exit="closed"
          drag={reduceMotion ? false : 'y'}
          dragControls={dragControls}
          dragListener={false}
          dragConstraints={{ top: 0, bottom: 0 }}
          dragElastic={{ top: 0, bottom: 0.4 }}
          onDragEnd={(_, info) => {
            const height = dialogRef.current?.getBoundingClientRect().height ?? 0;
            if (shouldDismissInteractionDrawer({ offsetY: info.offset.y, velocityY: info.velocity.y, height })) {
              onOpenChange(false);
            }
          }}
        >
          <div
            className="flex h-7 shrink-0 cursor-grab touch-none items-center justify-center active:cursor-grabbing"
            onPointerDown={(event) => {
              if (reduceMotion) return;
              dragControls.start(event);
            }}
            aria-hidden="true"
          >
            <span className="h-1.5 w-10 rounded-full bg-slate-300" />
          </div>
          <div className="flex min-h-0 flex-1 flex-col">{children}</div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
};