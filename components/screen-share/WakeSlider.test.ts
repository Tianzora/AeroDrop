import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import WakeSlider from './WakeSlider.tsx';

// 与 ChatPanel 语音页里实际使用的参数保持一致
const render = (overrides: Partial<React.ComponentProps<typeof WakeSlider>> = {}) =>
  renderToStaticMarkup(
    React.createElement(WakeSlider, {
      min: 0,
      max: 200,
      step: 10,
      value: 100,
      ariaLabel: '对方音量',
      formatValue: (v: number) => `${v}%`,
      showValue: false,
      height: 48,
      restHeight: 7,
      gap: 4,
      bars: 32,
      ...overrides,
    }),
  );

test('对方音量滑块：自带 role=slider 与 % 读屏文案，不再是被替换的 range 输入', () => {
  const markup = render();
  assert.match(markup, /role="slider"/);
  assert.match(markup, /aria-label="对方音量"/);
  assert.match(markup, /aria-valuemin="0"/);
  assert.match(markup, /aria-valuemax="200"/);
  assert.match(markup, /aria-valuenow="100"/);
  assert.match(markup, /aria-valuetext="100%"/);
  // 键盘可达：滑块本体是可聚焦的 <button>（tabindex=0）
  assert.match(markup, /tabindex="0"/);
  assert.doesNotMatch(markup, /type="range"/);
});

test('对方音量滑块：渲染 32 根条子，越界取值夹到 max', () => {
  const markup = render({ value: 500 });
  assert.equal((markup.match(/wake-slider__bar/g) ?? []).length, 32);
  assert.match(markup, /aria-valuenow="200"/);
  assert.match(markup, /aria-valuetext="200%"/);
});
