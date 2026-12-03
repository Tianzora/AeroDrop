import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';

export type ConfirmTone = 'warn' | 'danger';

export interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: ConfirmTone;
  icon?: ReactNode;
}

const FOCUSABLE =
  'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

const TONE_STYLES: Record<ConfirmTone, { icon: string; confirm: string }> = {
  warn: {
    icon: 'bg-amber-50 text-amber-700',
    confirm: 'bg-amber-700 text-white hover:bg-amber-800 focus-visible:ring-amber-300',
  },
  danger: {
    icon: 'bg-red-50 text-red-600',
    confirm: 'bg-red-600 text-white hover:bg-red-700 focus-visible:ring-red-300',
  },
};

/**
 * 可复用的无障碍确认弹窗（WAI-ARIA Dialog 模式）：
 * role=dialog + aria-modal + aria-labelledby/describedby；打开时锁定 body 滚动、
 * 焦点移入首个可聚焦元素、Tab/Shift+Tab 焦点循环、Esc 关闭、点击遮罩关闭，
 * 关闭后把焦点还原到触发元素。两处确认（接替共享 / 结束·离开房间）共用。
 */
export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  description,
  confirmLabel,
  cancelLabel = '取消',
  tone = 'danger',
  icon,
}: ConfirmDialogProps) {
  const reduceMotion = useReducedMotion();
  const panelRef = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  // 父组件每秒刷新共享计时，onClose 每次渲染都是新函数；只把它存进 ref，
  // 避免 effect 因依赖变化被反复拆除重建、每秒把焦点弹回触发按钮。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    if (!open) return;
    restoreRef.current = (typeof document !== 'undefined' ? document.activeElement : null) as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const focusTimer = window.setTimeout(() => {
      const nodes = panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE);
      (nodes && nodes.length > 0 ? nodes[0] : panelRef.current)?.focus();
    }, 0);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const nodes = panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE);
      if (!nodes || nodes.length === 0) {
        event.preventDefault();
        return;
      }
      const list = Array.from(nodes);
      const first = list[0];
      const last = list[list.length - 1];
      const active = document.activeElement;
      const inside = !!panelRef.current && panelRef.current.contains(active as Node);
      if (event.shiftKey) {
        if (active === first || !inside) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !inside) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.body.style.overflow = prevOverflow;
      window.clearTimeout(focusTimer);
      restoreRef.current?.focus?.();
    };
  }, [open]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-4"
          initial={reduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={reduceMotion ? { opacity: 1 } : { opacity: 0 }}
          transition={{ duration: reduceMotion ? 0 : 0.18, ease: 'easeOut' }}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) onClose();
          }}
        >
          <motion.div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={descriptionId}
            tabIndex={-1}
            initial={reduceMotion ? false : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reduceMotion ? { opacity: 1 } : { opacity: 0, y: 8 }}
            transition={{ duration: reduceMotion ? 0 : 0.18, ease: 'easeOut' }}
            className="w-full max-w-sm rounded-card bg-white p-6 shadow-card ring-1 ring-slate-200/70 focus:outline-none"
            onMouseDown={(event) => event.stopPropagation()}
          >
            {icon ? (
              <div className={'mb-4 inline-flex h-11 w-11 items-center justify-center rounded-control ' + TONE_STYLES[tone].icon}>
                {icon}
              </div>
            ) : null}
            <h3 id={titleId} className="text-lg font-semibold text-slate-900">
              {title}
            </h3>
            <p id={descriptionId} className="mt-2 text-sm leading-relaxed text-slate-600">
              {description}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="inline-flex h-10 items-center justify-center rounded-full px-4 text-sm font-medium text-slate-600 transition-colors motion-fast hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-300"
              >
                {cancelLabel}
              </button>
              <button
                type="button"
                onClick={onConfirm}
                className={'inline-flex h-10 items-center justify-center rounded-full px-4 text-sm font-semibold transition-colors motion-fast focus-visible:outline-none focus-visible:ring-2 ' + TONE_STYLES[tone].confirm}
              >
                {confirmLabel}
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  );
}
