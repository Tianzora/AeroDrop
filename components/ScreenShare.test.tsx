import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { ScreenShare } from './ScreenShare.tsx';

const renderShare = () =>
  renderToStaticMarkup(
    React.createElement(ScreenShare, {
      onNotification: () => undefined,
    }),
  );

test('初始态停在未共享/未观看的 closed 态', () => {
  const html = renderShare();
  assert.match(html, /data-state="closed"/);
  assert.match(html, /屏幕共享/);
  assert.match(html, /还没有开始共享/);
  assert.match(html, /开始共享屏幕/);
});

test('共享与观看入口都渲染能力说明', () => {
  const html = renderShare();
  // 没有真实 getDisplayMedia 时只允许走渲染层断言：入口文案与能力项必须存在，
  // 否则用户点不到共享/观看。状态机本身由 product-transfer e2e 覆盖。
  assert.match(html, /整个屏幕/);
  assert.match(html, /单个窗口/);
  assert.match(html, /浏览器标签/);
  // 初始态不能误报「正在共享」或「正在观看」。
  assert.doesNotMatch(html, /正在共享|正在观看/);
});

test('interactionPanelMode 不影响初始 closed 渲染', () => {
  const floating = renderToStaticMarkup(
    React.createElement(ScreenShare, {
      onNotification: () => undefined,
      interactionPanelMode: 'floating',
    }),
  );
  const inline = renderToStaticMarkup(
    React.createElement(ScreenShare, {
      onNotification: () => undefined,
      interactionPanelMode: 'inline',
    }),
  );
  assert.match(floating, /data-state="closed"/);
  assert.match(inline, /data-state="closed"/);
});
