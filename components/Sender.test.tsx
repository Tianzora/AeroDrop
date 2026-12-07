import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { Sender } from './Sender.tsx';

// Sender 渲染时读取 `window.location` 拼分享链接（`Sender.tsx:1568`），SSR 的
// node:test 里没有 window，这里只补组件真正需要的最小面；effect 与事件监听在
// SSR 不执行，因此不需要 setInterval/addEventListener 等完整替身。
const withWindow = (run: () => void) => {
  const hadWindow = 'window' in globalThis;
  const previous = (globalThis as any).window;
  (globalThis as any).window = {
    location: { origin: 'https://drop.test', pathname: '/sender' },
  };
  try {
    run();
  } finally {
    if (hadWindow) (globalThis as any).window = previous;
    else delete (globalThis as any).window;
  }
};

const renderSender = () =>
  renderToStaticMarkup(
    React.createElement(Sender, {
      deviceName: '测试设备',
      onNotification: () => undefined,
    }),
  );

test('初始态渲染空文件列表与添加入口', () => {
  withWindow(() => {
    const html = renderSender();
    assert.match(html, /发送文件/);
    assert.match(html, /点击或拖拽文件/);
    assert.match(html, /选择文件夹/);
    // 两个 hidden 文件输入是文件/文件夹选择的唯一入口，丢一个就选不了目录。
    assert.match(html, /id="file-upload"/);
    assert.match(html, /id="folder-upload"/);
    assert.match(html, /webkitdirectory/);
    assert.match(html, /role="group" aria-label="添加文件或文件夹"/);
  });
});

test('初始态不显示传输进度与分享链接', () => {
  withWindow(() => {
    const html = renderSender();
    assert.doesNotMatch(html, /传输中|已完成/);
    assert.doesNotMatch(html, /\?code=/);
    // 开始按钮只在选中文件后才出现；初始态不应提前进入传输 UI。
    assert.match(html, /点击或拖拽文件/);
    assert.equal(html.includes('data-transfer-state="transferring"'), false);
  });
});

test('挂载与卸载都不需要真实 window.eventTarget API', () => {
  // 这条用例把「SSR 渲染无需 addEventListener/setInterval」钉住：如果后续改动
  // 在渲染期（而不是 effect 里）读 window.setInterval，这里会先失败，而不是等到
  // 某个浏览器才暴露。
  withWindow(() => {
    const html = renderSender();
    assert.ok(html.length > 500);
  });
});
