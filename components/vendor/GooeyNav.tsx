'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, MouseEvent as ReactMouseEvent, ReactNode } from 'react';

export interface GooeyNavItem {
  label?: string;
  href?: string;
  icon?: ReactNode;
  dataDemoMode?: string;
}

type GooeyTheme = 'light' | 'dark';
type GooeySize = 'sm' | 'md' | 'lg';

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PillBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PillState {
  mass: number;
  scale: number;
  velocity: number;
  outgoing: number;
}

type DropPhase = 'waiting' | 'flying' | 'absorbing';

interface DropState {
  x: number;
  y: number;
  vx: number;
  vy: number;
  mass: number;
  size: number;
  given: number;
  source: number;
  index: number;
  leave: number;
  emerged: number;
  absorbed: number;
  state: DropPhase;
  tint: number[] | null;
  start?: number;
  duration?: number;
  path?: number[];
}

interface Box {
  cx: number;
  cy: number;
  hw: number;
  hh: number;
}

interface Blob {
  x: number;
  y: number;
  r: number;
  tx: number;
  ty: number;
  tint: number[] | null;
}

interface HoverState {
  x: number;
  y: number;
  w: number;
  h: number;
  alpha: number;
  index: number;
}

interface NavPipeline {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
  buffer: WebGLBuffer;
  position: number;
}

interface GooeySettings {
  animationTime: number;
  particleCount: number;
  timeVariance: number;
  spread: number;
  gooeyness: number;
  wobble: number;
  hoverEffect: boolean;
  pillRgb: number[];
  tints: number[][];
  hoverRgb: number[];
  shadow: number;
}

interface GooeyNavProps {
  items?: GooeyNavItem[];
  initialActiveIndex?: number;
  activeIndex?: number;
  onChange?: (index: number, item: GooeyNavItem) => void;
  theme?: GooeyTheme;
  color?: string;
  activeTextColor?: string;
  colors?: string[];
  size?: GooeySize;
  frame?: boolean;
  animationTime?: number;
  particleCount?: number;
  timeVariance?: number;
  spread?: number;
  gooeyness?: number;
  wobble?: number;
  hoverEffect?: boolean;
  className?: string;
  /** 导航地标的可访问名称；默认「主导航」。 */
  ariaLabel?: string;
  style?: CSSProperties;
}

const useIsomorphicLayoutEffect: typeof useEffect =
  typeof window === 'undefined' ? useEffect : useLayoutEffect;

const THEMES: Record<GooeyTheme, Record<string, string>> = {
  dark: {
    '--gn-frame': 'rgba(38, 35, 46, 0.66)',
    '--gn-frame-edge': 'rgba(255, 255, 255, 0.08)',
    '--gn-frame-highlight': 'rgba(255, 255, 255, 0.07)',
    '--gn-frame-shadow': '0 22px 44px -20px rgba(0, 0, 0, 0.8), 0 6px 16px -8px rgba(0, 0, 0, 0.5)',
    '--gn-ink': '#f4f4f5',
    '--gn-muted': 'rgba(244, 244, 245, 0.62)'
  },
  light: {
    '--gn-frame': 'rgba(240, 240, 243, 0.8)',
    '--gn-frame-edge': 'rgba(24, 24, 27, 0.07)',
    '--gn-frame-highlight': 'rgba(255, 255, 255, 0.95)',
    '--gn-frame-shadow': '0 22px 44px -22px rgba(24, 24, 27, 0.3), 0 6px 16px -10px rgba(24, 24, 27, 0.16)',
    '--gn-ink': '#27272a',
    '--gn-muted': 'rgba(39, 39, 42, 0.62)'
  }
};

const PILLS: Record<GooeyTheme, { color: string; hover: string; shadow: number }> = {
  dark: { color: '#f4f4f5', hover: 'rgba(255, 255, 255, 0.08)', shadow: 0.4 },
  light: { color: '#27272a', hover: 'rgba(24, 24, 27, 0.06)', shadow: 0.2 }
};

const SIZES: Record<GooeySize, Record<string, string>> = {
  sm: { '--gn-pad': '5px', '--gn-gap': '2px', '--gn-font': '13px', '--gn-x': '13px', '--gn-y': '7px' },
  md: { '--gn-pad': '6px', '--gn-gap': '4px', '--gn-font': '14px', '--gn-x': '16px', '--gn-y': '9px' },
  lg: { '--gn-pad': '7px', '--gn-gap': '6px', '--gn-font': '16px', '--gn-x': '20px', '--gn-y': '11px' }
};

const ROOT = 'relative inline-flex max-w-full text-[length:var(--gn-font)] leading-[1.2]';
const FRAMED =
  'rounded-full p-[var(--gn-pad)] backdrop-blur-[20px] backdrop-saturate-[1.6] [background:var(--gn-frame)] [box-shadow:var(--gn-frame-shadow)]';
const LIST_BASE = 'm-0 flex w-full list-none flex-wrap gap-[var(--gn-gap)] p-0';
const LIST = `relative z-40 ${LIST_BASE}`;
const LINK_BASE =
  'inline-flex w-full items-center justify-center gap-2 whitespace-nowrap rounded-full border-none bg-transparent px-[var(--gn-x)] py-[var(--gn-y)] [font-family:inherit] [font-size:inherit] [line-height:inherit] font-medium no-underline';
const LINK = `${LINK_BASE} cursor-pointer text-[var(--gn-muted)] transition-none [-webkit-tap-highlight-color:transparent] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--gn-ink)]`;
const ICON = 'inline-flex flex-none [&_svg]:h-[1.15em] [&_svg]:w-[1.15em]';
const RIM =
  'pointer-events-none absolute inset-0 rounded-[inherit] [box-shadow:inset_0_0_0_1px_var(--gn-frame-edge),inset_0_1px_0_var(--gn-frame-highlight)]';

const DEFAULT_ITEMS: GooeyNavItem[] = [
  { label: 'Home', href: '#' },
  { label: 'Work', href: '#' },
  { label: 'About', href: '#' },
  { label: 'Contact', href: '#' }
];

const MAX_DROPS = 32;
const MAX_PILLS = 4;
const MARGIN = 72;

const VERTEX = `#version 300 es
in vec2 aPosition;
void main() {
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`;

const FRAGMENT = `#version 300 es
precision highp float;

uniform vec2 uSize;
uniform float uRatio;
uniform vec4 uPills[${MAX_PILLS}];
uniform vec4 uHover;
uniform vec4 uDrops[${MAX_DROPS}];
uniform vec2 uTails[${MAX_DROPS}];
uniform vec3 uTints[${MAX_DROPS}];
uniform int uCount;
uniform float uSmooth;
uniform vec3 uPill;
uniform vec4 uHoverColor;
uniform float uShadow;

out vec4 outColor;

float sdPill(vec2 p, vec4 box) {
  vec2 extent = max(box.zw, vec2(0.0));
  float r = min(extent.x, extent.y);
  vec2 q = abs(p - box.xy) - extent + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

float sdCapsule(vec2 p, vec2 a, vec2 b, float r) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 0.0001), 0.0, 1.0);
  return length(pa - ba * h) - r;
}

vec4 blend(vec4 a, vec4 b, float k) {
  float h = clamp(0.5 + 0.5 * (b.w - a.w) / k, 0.0, 1.0);
  return vec4(mix(b.rgb, a.rgb, h), mix(b.w, a.w, h) - k * h * (1.0 - h));
}

vec4 field(vec2 p) {
  vec4 shape = vec4(uPill, 1e5);
  for (int i = 0; i < ${MAX_PILLS}; i++) {
    vec4 pill = uPills[i];
    if (pill.z <= 0.0) continue;
    shape = blend(shape, vec4(uPill, sdPill(p, pill)), uSmooth);
  }
  for (int i = 0; i < ${MAX_DROPS}; i++) {
    if (i >= uCount) break;
    vec4 drop = uDrops[i];
    if (drop.z <= 0.0) continue;
    float d = sdCapsule(p, drop.xy, drop.xy - uTails[i], drop.z);
    if (d > shape.w + uSmooth) continue;
    shape = blend(shape, vec4(uTints[i], d), uSmooth);
  }
  return shape;
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, uSize.y * uRatio - gl_FragCoord.y) / uRatio;
  vec4 shape = field(p);
  float d = shape.w;
  float aa = max(fwidth(d), 0.35);
  float body = clamp(0.5 - d / aa, 0.0, 1.0);

  vec2 grad = vec2(dFdx(d), -dFdy(d));
  vec2 n = length(grad) > 0.0001 ? normalize(grad) : vec2(0.0, 1.0);
  float rim = (1.0 - smoothstep(0.0, 1.6, -d)) * max(0.0, -n.y) * 0.3;
  vec3 fill = mix(shape.rgb, vec3(1.0), rim) * (1.0 - 0.06 * max(0.0, n.y) * (1.0 - smoothstep(0.0, 6.0, -d)));

  float lifted = field(p - vec2(0.0, 3.0)).w;
  float shadow = (1.0 - smoothstep(-3.0, 9.0, lifted)) * uShadow * (1.0 - body);

  float hover = clamp(0.5 - sdPill(p, uHover) / aa, 0.0, 1.0) * uHoverColor.a;

  vec4 color = vec4(0.0, 0.0, 0.0, shadow);
  color = vec4(uHoverColor.rgb * hover, hover) + color * (1.0 - hover);
  color = vec4(fill * body, body) + color * (1.0 - body);
  outColor = color;
}
`;

const parse = (value: string): number[] => {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(value).trim());
  if (match) {
    const hex = match[1].length === 3 ? match[1].replace(/./g, (digit) => digit + digit) : match[1];
    return [0, 2, 4].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255).concat(1);
  }
  const rgba = /rgba?\(([^)]+)\)/i.exec(String(value));
  if (rgba) {
    const parts = rgba[1].split(',').map((part) => parseFloat(part));
    return [parts[0] / 255, parts[1] / 255, parts[2] / 255, parts[3] ?? 1];
  }
  return [1, 1, 1, 1];
};

const contrastInk = (rgb: number[]): string =>
  0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2] > 0.55 ? '#18161d' : '#ffffff';

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

const travelEase = (t: number): number => {
  const x = clamp01(t);
  return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2;
};

const bezier = (a: number, b: number, c: number, d: number, t: number): number => {
  const u = 1 - t;
  return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
};

const compile = (gl: WebGL2RenderingContext, type: number, source: string): WebGLShader => {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  return shader;
};

const UNIFORMS = [
  'uSize',
  'uRatio',
  'uPills',
  'uHover',
  'uDrops',
  'uTails',
  'uTints',
  'uCount',
  'uSmooth',
  'uPill',
  'uHoverColor',
  'uShadow'
];

const build = (gl: WebGL2RenderingContext): NavPipeline | null => {
  const program = gl.createProgram()!;
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  const uniforms = Object.fromEntries(
    UNIFORMS.map((name) => [name, gl.getUniformLocation(program, name)])
  ) as Record<string, WebGLUniformLocation | null>;
  const buffer = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  return { program, uniforms, buffer, position: gl.getAttribLocation(program, 'aPosition') };
};

const GooeyNav = ({
  items = DEFAULT_ITEMS,
  initialActiveIndex = 0,
  activeIndex,
  onChange,
  theme = 'dark',
  color,
  activeTextColor,
  colors = [],
  size = 'md',
  frame = true,
  animationTime = 600,
  particleCount = 15,
  timeVariance = 300,
  spread = 56,
  gooeyness = 0.5,
  wobble = 0.5,
  hoverEffect = true,
  className = '',
  ariaLabel = '主导航',
  style
}: GooeyNavProps) => {
  const [innerIndex, setInnerIndex] = useState(initialActiveIndex);
  const current = Math.min(Math.max(0, activeIndex ?? innerIndex), Math.max(0, items.length - 1));
  const [litIndex, setLitIndex] = useState(current);
  const litRef = useRef(litIndex);
  litRef.current = litIndex;
  const previousIndexRef = useRef(current);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const fallbackRef = useRef<HTMLSpanElement>(null);
  const engineRef = useRef<{ go: (index: number) => void; refresh: () => void } | null>(null);
  const motionRef = useRef({ animated: false, animationTime });
  motionRef.current.animationTime = animationTime;
  const indexRef = useRef(current);
  indexRef.current = current;
  const palette: GooeyTheme = theme === 'light' ? 'light' : 'dark';
  const pillColor = color || PILLS[palette].color;
  const pillRgb = parse(pillColor);
  const settings: GooeySettings = {
    animationTime,
    particleCount,
    timeVariance,
    spread,
    gooeyness,
    wobble,
    hoverEffect,
    pillRgb,
    tints: colors.map(parse),
    hoverRgb: parse(PILLS[palette].hover),
    shadow: PILLS[palette].shadow
  };
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const select = (index: number) => {
    if (index === current) return;
    if (activeIndex === undefined) setInnerIndex(index);
    onChange?.(index, items[index]);
  };

  useIsomorphicLayoutEffect(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    const list = listRef.current;
    const fallback = fallbackRef.current;
    if (!stage || !canvas || !list || !fallback) return;

    const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    let reduced = motionQuery.matches;
    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false });
    const pipeline = gl ? build(gl) : null;
    motionRef.current.animated = Boolean(pipeline) && !reduced;
    fallback.style.display = pipeline ? 'none' : 'block';
    canvas.style.display = pipeline ? 'block' : 'none';

    const view = { width: 0, height: 0, scale: 1 };
    let rects: Rect[] = [];
    let target = -1;
    const pills = new Map<number, PillState>();
    const drops: DropState[] = [];
    const hover: HoverState = { x: 0, y: 0, w: 0, h: 0, alpha: 0, index: -1 };
    const pillData = new Float32Array(MAX_PILLS * 4);
    const dropData = new Float32Array(MAX_DROPS * 4);
    const tailData = new Float32Array(MAX_DROPS * 2);
    const tintData = new Float32Array(MAX_DROPS * 3);
    let raf = 0;
    let syncRaf = 0;
    let readyRaf = 0;
    let last = 0;
    let disposed = false;

    const measure = (): void => {
      const box = stage.getBoundingClientRect();
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const scale = stage.clientWidth ? box.width / stage.clientWidth : 1;
      const s = scale > 0 ? scale : 1;
      view.width = box.width;
      view.height = box.height;
      view.scale = s;
      const outerWidth = box.width + MARGIN * 2;
      const outerHeight = box.height + MARGIN * 2;
      Object.assign(canvas.style, {
        left: `${-MARGIN / s}px`,
        top: `${-MARGIN / s}px`,
        width: `${outerWidth / s}px`,
        height: `${outerHeight / s}px`
      });
      const width = Math.max(1, Math.round(outerWidth * ratio));
      const height = Math.max(1, Math.round(outerHeight * ratio));
      let resized = false;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        resized = true;
      }
      rects = Array.from(list.children).map(item => {
        const rect = item.getBoundingClientRect();
        return { x: rect.left - box.left, y: rect.top - box.top, w: rect.width, h: rect.height };
      });

      // 改 canvas.width/height 会清空 WebGL drawing buffer。缩放过渡期间 measure 每帧重设尺寸，
      // 如果只测不画，最后一个尺寸会把静止胶囊留成空白；尺寸变了就立刻补一帧。
      if (resized && target >= 0) {
        if (!drops.length) settle(target);
        else render();
      }

      // 祖先节点的 transform 可能还在过渡（演示台会从初始 scale 过渡到 fitScale），
      // 而 ResizeObserver 只看布局尺寸、看不到 transform 变化；等缩放稳定后补测一次。
      cancelAnimationFrame(syncRaf);
      const measuredWidth = box.width;
      let attempts = 0;
      const syncScale = (): void => {
        if (disposed || attempts++ > 60) return;
        if (Math.abs(stage.getBoundingClientRect().width - measuredWidth) > 0.25) {
          measure();
          return;
        }
        syncRaf = requestAnimationFrame(syncScale);
      };
      syncRaf = requestAnimationFrame(syncScale);
    };

    const pill = (index: number): PillState => {
      if (!pills.has(index)) pills.set(index, { mass: 0, scale: 0, velocity: 0, outgoing: 0 });
      return pills.get(index)!;
    };

    const shape = (index: number, amount: number): PillBox | null => {
      const rect = rects[index];
      if (!rect || amount <= 0.002) return null;
      const h = rect.h * Math.min(1.08, 0.42 + 0.58 * Math.sqrt(Math.max(0, amount)));
      const w = Math.max(h, rect.w * Math.max(0, amount) ** 0.75);
      return { x: rect.x + rect.w / 2 - w / 2, y: rect.y + rect.h / 2 - h / 2, w, h };
    };

    const plan = (drop: DropState, index: number, now: number, fresh: boolean): void => {
      const s = settingsRef.current;
      const rect = rects[index];
      if (!rect) return;
      const reach = Math.max(0, s.spread);
      const ex = rect.x + rect.w / 2 + (Math.random() - 0.5) * rect.w * 0.45;
      const ey = rect.y + rect.h / 2 + (Math.random() - 0.5) * rect.h * 0.2;
      const base = Math.max(0.15, s.animationTime / 1000);
      const variance = (Math.random() - 0.5) * (Math.max(0, s.timeVariance) / 1000);
      const duration = Math.max(0.15, base * (0.62 + Math.random() * 0.32) + variance * 0.6);
      const out = Math.random() * Math.PI * 2;
      const into = Math.random() * Math.PI * 2;
      const burst = reach * (0.7 + Math.random() * 0.6);
      const swing = reach * (0.55 + Math.random() * 0.55);
      const carry = Math.min(duration / 3, 0.12);
      drop.index = index;
      drop.start = now;
      drop.duration = duration;
      drop.path = [
        drop.x,
        drop.y,
        fresh ? drop.x + Math.cos(out) * burst * 1.6 : drop.x + drop.vx * carry,
        fresh ? drop.y + Math.sin(out) * burst * 1.6 : drop.y + drop.vy * carry,
        ex + Math.cos(into) * swing * 1.5,
        ey + Math.sin(into) * swing * 1.5,
        ex,
        ey
      ];
    };

    const emit = (from: number, to: number, now: number): void => {
      const s = settingsRef.current;
      const source = pills.get(from);
      const rect = rects[from];
      if (!source || !rect || !rects[to]) return;
      const available = source.mass - source.outgoing;
      if (available <= 0.002) return;
      const room = MAX_DROPS - drops.length;
      const count = Math.min(room, Math.max(1, Math.round(Math.max(1, s.particleCount) * available)));
      if (count <= 0) return;
      const window = Math.max(0.15, s.animationTime / 1000) * 0.16;
      for (let i = 0; i < count; i++) {
        const mass = available / count;
        source.outgoing += mass;
        drops.push({
          x: rect.x + rect.w / 2 + (Math.random() - 0.5) * rect.w * 0.6,
          y: rect.y + rect.h / 2 + (Math.random() - 0.5) * rect.h * 0.3,
          vx: 0,
          vy: 0,
          mass,
          size: 0.8 + Math.random() * 0.4,
          given: 0,
          source: from,
          index: to,
          leave: now + Math.random() * window * 1000,
          emerged: 0,
          absorbed: 0,
          state: 'waiting',
          tint: s.tints.length ? s.tints[Math.floor(Math.random() * s.tints.length)] : null
        });
      }
    };

    const render = (): void => {
      const s = settingsRef.current;
      const height = rects[target]?.h ?? rects[0]?.h ?? 36;
      const smooth = height * (0.18 + 0.5 * clamp01(s.gooeyness));
      const boxes: Box[] = [];
      const blobs: Blob[] = [];
      for (const [index, state] of pills) {
        const box = shape(index, state.scale);
        if (box) boxes.push({ cx: box.x + box.w / 2, cy: box.y + box.h / 2, hw: box.w / 2, hh: box.h / 2 });
      }
      for (const drop of drops) {
        if (drop.state === 'waiting') continue;
        const radius = 0.26 * height * drop.size * Math.min(drop.emerged, 1 - drop.absorbed);
        if (radius <= 0.05) continue;
        const speed = Math.hypot(drop.vx, drop.vy);
        const length = Math.min(radius * 1.1, speed * 0.018);
        blobs.push({
          x: drop.x,
          y: drop.y,
          r: radius,
          tx: speed > 0.01 ? (drop.vx / speed) * length : 0,
          ty: speed > 0.01 ? (drop.vy / speed) * length : 0,
          tint: drop.tint
        });
      }

      if (!pipeline || !gl) {
        const box = shape(target, 1);
        if (box) {
          // 祖先 transform 缩放会让 CSS px 再缩一次；rects 已是缩放后的视口坐标，
          // 除回 scale 才能和 canvas 的 CSS 尺寸保持同一套坐标。
          const s = view.scale > 0 ? view.scale : 1;
          fallback.style.transform = `translate(${(box.x / s).toFixed(2)}px, ${(box.y / s).toFixed(2)}px)`;
          fallback.style.width = `${(box.w / s).toFixed(2)}px`;
          fallback.style.height = `${(box.h / s).toFixed(2)}px`;
        }
        fallback.style.opacity = box ? '1' : '0';
        return;
      }

      let slot = 0;
      for (const box of boxes) {
        if (slot >= MAX_PILLS) break;
        pillData[slot * 4] = box.cx + MARGIN;
        pillData[slot * 4 + 1] = box.cy + MARGIN;
        pillData[slot * 4 + 2] = box.hw;
        pillData[slot * 4 + 3] = box.hh;
        slot += 1;
      }
      pillData.fill(0, slot * 4);
      let count = 0;
      for (const blob of blobs) {
        if (count >= MAX_DROPS) break;
        dropData[count * 4] = blob.x + MARGIN;
        dropData[count * 4 + 1] = blob.y + MARGIN;
        dropData[count * 4 + 2] = blob.r;
        dropData[count * 4 + 3] = 0;
        tailData[count * 2] = blob.tx;
        tailData[count * 2 + 1] = blob.ty;
        const tint = blob.tint || s.pillRgb;
        tintData[count * 3] = tint[0];
        tintData[count * 3 + 1] = tint[1];
        tintData[count * 3 + 2] = tint[2];
        count += 1;
      }

      const { program, uniforms, buffer, position } = pipeline;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(position);
      gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
      gl.uniform2f(uniforms.uSize, view.width + MARGIN * 2, view.height + MARGIN * 2);
      gl.uniform1f(uniforms.uRatio, canvas.width / Math.max(1, view.width + MARGIN * 2));
      gl.uniform4fv(uniforms.uPills, pillData);
      gl.uniform4f(uniforms.uHover, hover.x + MARGIN, hover.y + MARGIN, hover.w / 2, hover.h / 2);
      gl.uniform4fv(uniforms.uDrops, dropData);
      gl.uniform2fv(uniforms.uTails, tailData);
      gl.uniform3fv(uniforms.uTints, tintData);
      gl.uniform1i(uniforms.uCount, count);
      gl.uniform1f(uniforms.uSmooth, smooth);
      gl.uniform3f(uniforms.uPill, s.pillRgb[0], s.pillRgb[1], s.pillRgb[2]);
      gl.uniform4f(uniforms.uHoverColor, s.hoverRgb[0], s.hoverRgb[1], s.hoverRgb[2], s.hoverRgb[3] * hover.alpha);
      gl.uniform1f(uniforms.uShadow, s.shadow);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };

    const frame = (now: number): void => {
      raf = 0;
      const s = settingsRef.current;
      const dt = Math.min(0.05, (now - last) / 1000 || 0);
      last = now;
      const emergeTime = 0.09;
      const absorbTime = 0.12;

      for (let i = drops.length - 1; i >= 0; i--) {
        const drop = drops[i];
        if (drop.state === 'waiting') {
          if (now < drop.leave) continue;
          drop.state = 'flying';
          plan(drop, drop.index, now, true);
        }
        if (drop.state === 'flying') {
          drop.emerged = Math.min(1, drop.emerged + dt / emergeTime);
          const source = pills.get(drop.source);
          if (source && drop.given < drop.mass) {
            const step = Math.min(drop.mass * (dt / emergeTime), drop.mass - drop.given);
            source.mass = Math.max(0, source.mass - step);
            source.outgoing = Math.max(0, source.outgoing - step);
            drop.given += step;
          }
          const t = clamp01((now - drop.start!) / 1000 / drop.duration!);
          const eased = travelEase(t);
          const [x0, y0, x1, y1, x2, y2, x3, y3] = drop.path!;
          const x = bezier(x0, x1, x2, x3, eased);
          const y = bezier(y0, y1, y2, y3, eased);
          if (dt > 0) {
            drop.vx = (x - drop.x) / dt;
            drop.vy = (y - drop.y) / dt;
          }
          drop.x = x;
          drop.y = y;
          if (t >= 1) drop.state = 'absorbing';
        }
        if (drop.state === 'absorbing') {
          const step = Math.min(1 - drop.absorbed, dt / absorbTime);
          drop.absorbed += step;
          drop.vx *= 0.8;
          drop.vy *= 0.8;
          const host = pill(drop.index);
          host.mass = Math.min(1, host.mass + drop.mass * step);
          if (drop.absorbed >= 1) drops.splice(i, 1);
        }
      }

      const zeta = reduced ? 1 : 1 - 0.72 * clamp01(s.wobble);
      const omega = 26;
      const steps = Math.max(1, Math.ceil(dt / (1 / 240)));
      const h = dt / steps;
      for (const [index, state] of pills) {
        for (let n = 0; n < steps; n++) {
          state.velocity += (omega * omega * (state.mass - state.scale) - 2 * zeta * omega * state.velocity) * h;
          state.scale += state.velocity * h;
        }
        if (index !== target && state.mass <= 0.002 && state.outgoing <= 0.002 && Math.abs(state.scale) < 0.004) {
          pills.delete(index);
        }
      }

      if (hover.index >= 0 && rects[hover.index]) {
        const rect = rects[hover.index];
        const k = 1 - Math.exp(-dt / 0.06);
        hover.x += (rect.x + rect.w / 2 - hover.x) * k;
        hover.y += (rect.y + rect.h / 2 - hover.y) * k;
        hover.w += (rect.w - hover.w) * k;
        hover.h += (rect.h - hover.h) * k;
      }
      const hoverGoal = s.hoverEffect && hover.index >= 0 && hover.index !== target ? 1 : 0;
      hover.alpha += (hoverGoal - hover.alpha) * (1 - Math.exp(-dt / 0.08));

      render();

      const host = pills.get(target);
      const resting =
        drops.length === 0 &&
        pills.size === 1 &&
        host &&
        Math.abs(host.mass - host.scale) < 0.0008 &&
        Math.abs(host.velocity) < 0.004;
      const hoverRect = rects[hover.index];
      const hovering =
        Math.abs(hoverGoal - hover.alpha) > 0.003 ||
        (hoverRect && Math.abs(hoverRect.x + hoverRect.w / 2 - hover.x) + Math.abs(hoverRect.w - hover.w) > 0.1);
      if (!resting || hovering) raf = requestAnimationFrame(frame);
      else {
        host!.mass = 1;
        host!.scale = 1;
        host!.velocity = 0;
        hover.alpha = hoverGoal;
        render();
      }
    };

    const wake = (): void => {
      if (raf || disposed) return;
      last = performance.now();
      raf = requestAnimationFrame(frame);
    };

    const settle = (index: number): void => {
      pills.clear();
      drops.length = 0;
      target = index;
      const state = pill(index);
      state.mass = 1;
      state.scale = 1;
      state.velocity = 0;
      render();
    };

    // 系统偏好可能在页面生命周期内切换（macOS 辅助功能、Windows 动画开关），
    // 只在挂载时读一次会让运行中的动画停在半程。这里改为订阅 change 事件：
    // 切到减少动态时立刻停掉 rAF 并落到目标位置；切回来时再唤醒动画。
    const onMotionPreferenceChange = (): void => {
      const next = motionQuery.matches;
      if (next === reduced) return;
      reduced = next;
      motionRef.current.animated = Boolean(pipeline) && !reduced;
      cancelAnimationFrame(raf);
      raf = 0;
      if (reduced) {
        hover.alpha = hover.index >= 0 ? 1 : 0;
        settle(target < 0 ? indexRef.current : target);
      } else {
        wake();
      }
    };
    motionQuery.addEventListener('change', onMotionPreferenceChange);

    const go = (index: number, animate: boolean): void => {
      if (index === target) return;
      if (!rects[index] || !animate || reduced || target < 0) {
        settle(index);
        return;
      }
      const now = performance.now();
      target = index;
      pill(index);
      for (const drop of drops) {
        drop.index = index;
        if (drop.state === 'flying') plan(drop, index, now, false);
        if (drop.state === 'absorbing') {
          drop.state = 'flying';
          drop.mass *= 1 - drop.absorbed;
          drop.absorbed = 0;
          plan(drop, index, now, false);
        }
      }
      for (const from of [...pills.keys()]) {
        if (from !== index) emit(from, index, now);
      }
      wake();
    };

    const onOver = (event: PointerEvent): void => {
      const target = event.target as Element | null;
      const item = target?.closest<HTMLElement>('[data-gooey-index]') ?? null;
      if (!item || !list.contains(item)) return;
      const index = Number(item.dataset.gooeyIndex);
      const rect = rects[index];
      if (!rect) return;
      if (hover.alpha < 0.01) {
        hover.x = rect.x + rect.w / 2;
        hover.y = rect.y + rect.h / 2;
        hover.w = rect.w;
        hover.h = rect.h;
      }
      hover.index = index;
      wake();
    };

    const onLeave = (): void => {
      hover.index = -1;
      wake();
    };

    const repaint = (): void => {
      measure();
      if (!drops.length) settle(target < 0 ? indexRef.current : target);
      else {
        render();
        wake();
      }
    };

    const resizeObserver = new ResizeObserver(repaint);
    resizeObserver.observe(stage);
    resizeObserver.observe(list);

    // 舞台可能从父级 display:none、标签页后台或屏幕外重新进入可见区；
    // ResizeObserver 不一定会为 display/visibility 变化补发尺寸变化，故显式重测重画。
    const visibilityObserver =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver((entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) return;
            repaint();
          });
    visibilityObserver?.observe(stage);
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') repaint();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    list.addEventListener('pointerover', onOver);
    list.addEventListener('pointerleave', onLeave);

    measure();
    settle(indexRef.current);
    // 首帧绘制后浏览器才完成合成；再补一帧，避免 drawing buffer 在静止态被清空。
    readyRaf = requestAnimationFrame(() => {
      if (disposed) return;
      repaint();
    });
    document.fonts?.ready.then(() => {
      if (disposed) return;
      repaint();
    });

    engineRef.current = {
      go: (index: number) => go(index, true),
      refresh: () => {
        render();
        wake();
      }
    };

    return () => {
      disposed = true;
      motionQuery.removeEventListener('change', onMotionPreferenceChange);
      cancelAnimationFrame(raf);
      cancelAnimationFrame(syncRaf);
      cancelAnimationFrame(readyRaf);
      resizeObserver.disconnect();
      visibilityObserver?.disconnect();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      list.removeEventListener('pointerover', onOver);
      list.removeEventListener('pointerleave', onLeave);
      if (gl && pipeline) {
        gl.deleteBuffer(pipeline.buffer);
        gl.deleteProgram(pipeline.program);
      }
      motionRef.current.animated = false;
      engineRef.current = null;
    };
  }, [items.length]);

  useEffect(() => {
    engineRef.current?.go(current);
  }, [current]);

  // 文字只在液体真正盖住 / 离开它之后才换色；中途再次点击时清掉旧计时器，
  // 以当前仍在白字的项作为源项重新排期，避免旧计时器把新目标提前染白。
  useEffect(() => {
    const previous = previousIndexRef.current;
    previousIndexRef.current = current;
    if (current === previous) return;
    const motion = motionRef.current;
    if (!motion.animated) {
      setLitIndex(current);
      return;
    }
    const lit = litRef.current;
    const source = lit >= 0 ? lit : previous;
    if (source === current) {
      setLitIndex(current);
      return;
    }
    if (lit >= 0) setLitIndex(lit);
    const timers = [
      window.setTimeout(
        () => setLitIndex((value) => (value === source ? -1 : value)),
        Math.round(motion.animationTime * 0.22)
      ),
      window.setTimeout(() => setLitIndex(current), Math.round(motion.animationTime * 0.55))
    ];
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [current]);

  useEffect(() => {
    engineRef.current?.refresh();
  }, [pillColor, palette, gooeyness, size, frame]);

  const textColor = activeTextColor || contrastInk(pillRgb);

  const labels = () =>
    items.map((item, index) => {
      const ink = index === litIndex ? textColor : 'var(--gn-muted)';
      const content = (
        <>
          {item.icon && <span className={ICON}>{item.icon}</span>}
          {item.label && <span>{item.label}</span>}
        </>
      );
      const shared = {
        className: LINK,
        style: { color: ink },
        // 导航按钮不是开关，aria-pressed 语义不成立；用 aria-current 表达当前页。
        'aria-current': index === current ? ('page' as const) : undefined,
        'data-demo-mode': item.dataDemoMode,
        onClick: (event: ReactMouseEvent<HTMLElement>) => {
          if (!item.href || item.href === '#') event.preventDefault();
          select(index);
        }
      };
      return (
        <li
          key={index}
          className="flex flex-1"
          data-gooey-index={index}
          data-active={index === current ? '' : undefined}
        >
          {item.href ? (
            <a href={item.href} {...shared}>
              {content}
            </a>
          ) : (
            <button type="button" {...shared}>
              {content}
            </button>
          )}
        </li>
      );
    });

  return (
    <nav
      className={`${ROOT}${frame ? ` ${FRAMED}` : ''} ${className}`.trim()}
      aria-label={ariaLabel}
      style={
        {
          ...(SIZES[size] ?? SIZES.md),
          ...THEMES[palette],
          '--gn-pill': pillColor,
          '--gn-active-ink': textColor,
          ...style
        } as CSSProperties
      }
    >
      {frame && <span className={RIM} />}
      <div ref={stageRef} className="relative w-full max-w-full">
        <span
          ref={fallbackRef}
          className="pointer-events-none absolute left-0 top-0 hidden rounded-full bg-[var(--gn-pill)]"
          aria-hidden="true"
        />
        <ul ref={listRef} className={LIST}>
          {labels()}
        </ul>
        <canvas ref={canvasRef} className="pointer-events-none absolute left-0 top-0 z-30" aria-hidden="true" />
      </div>
    </nav>
  );
};

export default GooeyNav;
