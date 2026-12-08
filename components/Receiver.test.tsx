import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { Receiver } from './Receiver.tsx';

const renderReceiver = (initialCode?: string) =>
  renderToStaticMarkup(
    React.createElement(Receiver, {
      deviceName: '测试设备',
      initialCode,
      onNotification: () => undefined,
    }),
  );

test('初始态渲染 6 位口令输入槽与数字键盘', () => {
  const html = renderReceiver();
  assert.match(html, /接收文件/);
  assert.match(html, /输入 6 位口令/);
  assert.match(html, /aria-label="6 位口令"/);
  assert.match(html, /粘贴/);
  assert.match(html, /清空/);
});

test('初始态不显示传输进度与下载完成界面', () => {
  const html = renderReceiver();
  assert.doesNotMatch(html, /确认并下载|下载完成|传输失败/);
});

test('模块顶层不依赖浏览器 DOM，可在 Node 中直接加载渲染', () => {
  const html = renderReceiver('123456');
  assert.ok(html.length > 500);
});
