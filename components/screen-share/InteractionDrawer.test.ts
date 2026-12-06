import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DRAWER_DISMISS_VELOCITY,
  handleDrawerTabKeyDown,
  mergePortalFocusables,
  resolveDrawerMetrics,
  resolveInteractionPanelLayout,
  shouldDismissInteractionDrawer,
} from './InteractionDrawer.tsx';

test('布局分档：<640 抽屉、640–1260 卡内堆叠、>1260 且放得下才浮层', () => {
  // 窄屏永远不堆在卡片里，即使上一次桌面浮层的 rect 还残留。
  assert.equal(resolveInteractionPanelLayout('floating', true, false), 'drawer');
  assert.equal(resolveInteractionPanelLayout('floating', true, true), 'drawer');
  // 中宽（640–1260）沿用卡内堆叠。
  assert.equal(resolveInteractionPanelLayout('floating', false, false), 'inline');
  // 桌面右侧放得下才是浮层。
  assert.equal(resolveInteractionPanelLayout('floating', false, true), 'floating');
  // demo 的 inline 覆盖优先于一切。
  assert.equal(resolveInteractionPanelLayout('inline', true, false), 'inline');
  assert.equal(resolveInteractionPanelLayout('inline', false, true), 'inline');
});

test('抽屉高度：默认占视口 70%，键盘弹出时贴住 visualViewport 并收紧', () => {
  // 390×844 手机，无键盘。
  assert.deepEqual(
    resolveDrawerMetrics({ layoutViewportHeight: 844, visualViewportHeight: 844, visualViewportOffsetTop: 0 }),
    { height: 591, bottom: 0 },
  );
  // 360×800 手机，无键盘。
  assert.deepEqual(
    resolveDrawerMetrics({ layoutViewportHeight: 800, visualViewportHeight: 800, visualViewportOffsetTop: 0 }),
    { height: 560, bottom: 0 },
  );
  // 键盘弹出：可视区 500，抽屉让到 492（留 8px 呼吸），底边贴可视区底。
  assert.deepEqual(
    resolveDrawerMetrics({ layoutViewportHeight: 844, visualViewportHeight: 500, visualViewportOffsetTop: 0 }),
    { height: 492, bottom: 344 },
  );
  // iOS 把可视区上移时，bottom 跟着抬高，输入框不会被键盘盖住。
  assert.deepEqual(
    resolveDrawerMetrics({ layoutViewportHeight: 844, visualViewportHeight: 400, visualViewportOffsetTop: 50 }),
    { height: 392, bottom: 394 },
  );
  // 极端矮可视区：保留 240px 的最小可用高度。
  assert.deepEqual(
    resolveDrawerMetrics({ layoutViewportHeight: 844, visualViewportHeight: 200, visualViewportOffsetTop: 0 }),
    { height: 240, bottom: 644 },
  );
});

test('下拉关闭：超过 25% 高度或甩速超过阈值', () => {
  const height = 600;
  assert.equal(shouldDismissInteractionDrawer({ offsetY: height * 0.25, velocityY: 0, height }), false);
  assert.equal(shouldDismissInteractionDrawer({ offsetY: height * 0.25 + 1, velocityY: 0, height }), true);
  assert.equal(shouldDismissInteractionDrawer({ offsetY: 0, velocityY: DRAWER_DISMISS_VELOCITY + 1, height }), true);
  assert.equal(shouldDismissInteractionDrawer({ offsetY: 0, velocityY: -800, height }), false);
});

test('音量浮层的可聚焦元素按视觉顺序并入 Tab 循环，排在「音量设置」按钮之后', () => {
  const base = ['聊天tab', '语音tab', '音量设置', '静音', '离开语音'];
  const portal = ['麦克风滑块', '对方音量滑块'];
  const isTrigger = (node: string) => node === '音量设置';

  // 浮层没打开（portal 为空）时原样返回，列表里自然没有它。
  assert.deepEqual(mergePortalFocusables(base, [], isTrigger), base);
  // 打开后：浮层两滑块紧跟在触发按钮之后，再接抽屉底部其余按钮，Tab 不会跑出模态。
  assert.deepEqual(mergePortalFocusables(base, portal, isTrigger), [
    '聊天tab',
    '语音tab',
    '音量设置',
    '麦克风滑块',
    '对方音量滑块',
    '静音',
    '离开语音',
  ]);
  // 找不到触发按钮时追加到末尾，保证仍落在循环内。
  assert.deepEqual(mergePortalFocusables(['a', 'b'], portal, isTrigger), [
    'a',
    'b',
    '麦克风滑块',
    '对方音量滑块',
  ]);
});

const makeFocusNode = (name: string) => ({
  name,
  focused: false,
  focus() {
    this.focused = true;
  },
});
const makeTabEvent = (shiftKey = false) => ({
  shiftKey,
  defaultPrevented: false,
  preventDefault() {
    this.defaultPrevented = true;
  },
});

test('抽屉完全接管 Tab：中间元素也 preventDefault 并落到列表下一项', () => {
  const a = makeFocusNode('a');
  const b = makeFocusNode('b');
  const c = makeFocusNode('c');
  const event = makeTabEvent(false);

  handleDrawerTabKeyDown(event, [a, b, c], b, null);

  assert.equal(event.defaultPrevented, true);
  assert.equal(b.focused, false);
  assert.equal(c.focused, true);
});

test('抽屉完全接管 Tab：首项 Shift+Tab 落到末项', () => {
  const a = makeFocusNode('a');
  const b = makeFocusNode('b');
  const c = makeFocusNode('c');
  const event = makeTabEvent(true);

  handleDrawerTabKeyDown(event, [a, b, c], a, null);

  assert.equal(event.defaultPrevented, true);
  assert.equal(c.focused, true);
  assert.equal(a.focused, false);
});

test('抽屉完全接管 Tab：activeElement 不在列表时 Tab 回第一项', () => {
  const a = makeFocusNode('a');
  const b = makeFocusNode('b');
  const body = makeFocusNode('body');
  const event = makeTabEvent(false);

  handleDrawerTabKeyDown(event, [a, b], body, null);

  assert.equal(event.defaultPrevented, true);
  assert.equal(a.focused, true);
});

test('抽屉完全接管 Tab：列表为空时落回 fallback 且仍 preventDefault', () => {
  const dialog = makeFocusNode('dialog');
  const event = makeTabEvent(false);

  handleDrawerTabKeyDown(event, [], null, dialog);

  assert.equal(event.defaultPrevented, true);
  assert.equal(dialog.focused, true);
});