import type { CSSProperties } from 'react';
import { Inbox, Monitor, Send } from 'lucide-react';
import type { Mode } from '../services/initialRouteState';
import { MODE_ORDER } from '../services/swipeNavigation';
import GooeyNav, { type GooeyNavItem } from './vendor/GooeyNav';

const NAV_ITEMS: GooeyNavItem[] = [
  { label: '发送', icon: <Send size={18} />, dataDemoMode: 'send' },
  { label: '接收', icon: <Inbox size={18} />, dataDemoMode: 'receive' },
  { label: '共享', icon: <Monitor size={18} />, dataDemoMode: 'screen' },
];

interface AppModeNavProps {
  activeMode: Mode;
  onChange: (mode: Mode) => void;
}

/**
 * 顶部主导航：白底胶囊 + React Bits Gooey Nav 液滴动画。
 * GooeyNav 的尺寸变量按原导航按钮高度（44px）校准，外层 p-1.5 后整条仍为 58px。
 */
export function AppModeNav({ activeMode, onChange }: AppModeNavProps) {
  const activeIndex = Math.max(0, MODE_ORDER.indexOf(activeMode));

  return (
    <div className="w-full max-w-xl mb-8 relative z-10">
      <div className="bg-white p-1.5 rounded-full shadow-card border border-slate-50 overflow-hidden">
        <GooeyNav
          items={NAV_ITEMS}
          activeIndex={activeIndex}
          onChange={(index) => {
            const mode = MODE_ORDER[index];
            if (mode) onChange(mode);
          }}
          theme="light"
          color="#2563eb"
          activeTextColor="#fff"
          frame={false}
          size="md"
          animationTime={520}
          particleCount={6}
          timeVariance={200}
          spread={28}
          gooeyness={0.35}
          wobble={0.35}
          className="w-full"
          style={{ '--gn-y': '13.6px' } as CSSProperties}
        />
      </div>
    </div>
  );
}
