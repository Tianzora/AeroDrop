import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { ProfileMenu } from './ProfileMenu.tsx';

const render = () => renderToStaticMarkup(React.createElement(ProfileMenu));

test('标题栏身份入口可访问，未设置时显示访客名与预设头像', () => {
  const markup = render();
  assert.match(markup, /aria-label="设置资料"/);
  assert.match(markup, /title="设置资料"/);
  assert.match(markup, /aria-haspopup="dialog"/);
  assert.match(markup, /访客-\d{4}/);
});

test('设置资料弹窗用原生 dialog：默认不打开，无遮罩，移除 aria-modal', () => {
  const markup = render();
  // dialog 常驻 DOM（原生惰性渲染），但未带 open 属性时浏览器不显示、无遮罩层。
  assert.match(markup, /<dialog[^>]*aria-labelledby="[^"]*"/);
  assert.doesNotMatch(markup, /<dialog[^>]*\sopen(?:=|\s|>)/);
  // 原生 showModal 自带焦点困定 / 页面 inert，无需 aria-modal。
  assert.doesNotMatch(markup, /aria-modal/);
  assert.doesNotMatch(markup, /role="dialog"/);
});
