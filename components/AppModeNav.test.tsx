import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { Mode } from '../services/initialRouteState';
import { AppModeNav } from './AppModeNav.tsx';
import GooeyNav from './vendor/GooeyNav.tsx';

type GooeyProps = {
  children?: React.ReactNode;
  onChange?: (index: number) => void;
};

const renderNav = (activeMode: Mode) =>
  renderToStaticMarkup(
    React.createElement(AppModeNav, { activeMode, onChange: () => {} }),
  );

const buttonTags = (html: string) =>
  html
    .split('<button')
    .slice(1)
    .map((part) => part.split('>')[0] ?? '');

const findElement = (
  node: React.ReactNode,
  type: React.ElementType,
): React.ReactElement<GooeyProps> | null => {
  if (!React.isValidElement(node)) return null;
  const element = node as React.ReactElement<GooeyProps>;
  if (element.type === type) return element;
  for (const child of React.Children.toArray(element.props.children)) {
    const found = findElement(child, type);
    if (found) return found;
  }
  return null;
};

test('渲染三个模式按钮，并且只有当前项 aria-current="page"', () => {
  const html = renderNav('receive');
  const tags = buttonTags(html);

  assert.equal(tags.length, 3);
  for (const mode of ['send', 'receive', 'screen']) {
    assert.ok(
      tags.some((tag) => tag.includes(`data-demo-mode="${mode}"`)),
      `缺少 data-demo-mode="${mode}"`,
    );
  }

  const current = tags.filter((tag) => tag.includes('aria-current="page"'));
  assert.equal(current.length, 1);
  assert.ok(current[0]?.includes('data-demo-mode="receive"'));
  assert.ok(tags.every((tag) => !tag.includes('aria-pressed')));
  assert.match(html, /<nav[^>]*aria-label="主导航"/);
  assert.match(html, /发送/);
  assert.match(html, /接收/);
  assert.match(html, /共享/);
});

test('把选中的 tab 下标映射回模式回调', () => {
  const calls: Mode[] = [];
  const tree = AppModeNav({
    activeMode: 'send',
    onChange: (mode) => {
      calls.push(mode);
    },
  });
  const gooey = findElement(tree, GooeyNav);

  assert.ok(gooey, 'AppModeNav 没有渲染 GooeyNav');
  gooey.props.onChange?.(2);
  gooey.props.onChange?.(1);
  assert.deepEqual(calls, ['screen', 'receive']);
});