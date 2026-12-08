import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { ChatPanel, MemberRow, VolumePopover, formatClock, handleDraftChange, handleDraftKeyDown, handleVolumePopoverKeyDown, isChatSendDisabled, resolveAuthor, resolveVolumePopoverLayout, submitChatDraft } from './ChatPanel.tsx';
import type { RoomVoiceApi } from '../../services/voice/useRoomVoice';

const baseProps: React.ComponentProps<typeof ChatPanel> = {
  role: 'viewer',
  connected: true,
  messages: [],
  onSend: () => {},
  connectingHint: '正在建立聊天通道',
};

const makeVoice = (overrides: Partial<RoomVoiceApi> = {}): RoomVoiceApi => ({
  joined: true,
  muted: false,
  volume: 100,
  micVolume: 100,
  remoteMemberCount: 0,
  error: null,
  joinVoice: async () => {},
  leaveVoice: () => {},
  toggleMute: async () => {},
  setVolume: () => {},
  setMicVolume: () => {},
  attachConnection: () => {},
  reset: () => {},
  ...overrides,
});

const render = (overrides: Partial<React.ComponentProps<typeof ChatPanel>> = {}) =>
  renderToStaticMarkup(React.createElement(ChatPanel, { ...baseProps, ...overrides }));

test('聊天以页面内嵌面板渲染，不再出现右下角悬浮入口', () => {
  const markup = render({ connected: false });

  assert.match(markup, /aria-label="房间聊天"/);
  assert.match(markup, /rounded-card/);
  assert.match(markup, /正在建立聊天通道/);
  assert.doesNotMatch(markup, /aria-label="打开聊天"/);
  assert.doesNotMatch(markup, /fixed bottom-4 right-4/);
  // 展开/收起只由共享卡右上角唯一的「互动」按钮承担，面板内不再放第二个收起控件。
  assert.doesNotMatch(markup, /收起聊天/);
});

test('观看端未连接时禁用输入并展示连接提示', () => {
  const markup = render({ role: 'viewer', connected: false });

  assert.match(markup, /bg-white/);
  assert.match(markup, /正在建立聊天通道/);
  assert.match(markup, /连接后即可聊天/);
  assert.match(markup, /<input[^>]*disabled=""/);
});

test('房主还没有观众时也能先留言，消息会先进本地历史', () => {
  const markup = render({ role: 'sender', connected: false, messages: [] });

  assert.match(markup, /等待观众/);
  assert.match(markup, /1 人在房间/);
  assert.doesNotMatch(markup, /房主可先留言，访客加入后能看到历史/);
  assert.match(markup, /还没有消息/);
  assert.doesNotMatch(markup, /<input[^>]*disabled=""/);
  assert.match(markup, /placeholder="输入消息，回车发送"/);
});

test('发送按钮空态禁用、有字才可用，且禁用时置灰', () => {
  // 纯函数覆盖三种情况：可写 + 空、可写 + 有字、不可写 + 有字。
  assert.equal(isChatSendDisabled(true, ''), true);
  assert.equal(isChatSendDisabled(true, '   '), true);
  assert.equal(isChatSendDisabled(true, '你好'), false);
  assert.equal(isChatSendDisabled(false, '你好'), true);

  const markup = render({ role: 'sender', connected: false, messages: [] });
  assert.match(markup, /<button[^>]*disabled=""[^>]*aria-label="发送"/);
  assert.match(markup, /disabled:bg-slate-300/);
  assert.doesNotMatch(markup, /disabled:opacity-40/);
});

test('有消息时逐条渲染发送者、时间和文本，且不出现导出入口', () => {
  const ts = new Date(2026, 0, 2, 9, 5).getTime();
  const markup = render({
    role: 'viewer',
    messages: [
      { id: 'm1', fromPeerId: 'peer-alpha', ts, text: '你好\n世界' },
      { id: 'm2', fromPeerId: 'peer-beta', ts, text: '收到' },
    ],
  });

  // 观看端看到的对方消息统一显示为“房主”，不把 peer id 暴露在界面上。
  assert.equal((markup.match(/>房主</g) ?? []).length, 2);
  assert.doesNotMatch(markup, /peer-alpha|peer-beta/);
  assert.match(markup, /09:05/);
  assert.match(markup, /你好\n世界/);
  assert.match(markup, /收到/);
  assert.doesNotMatch(markup, /导出聊天记录/);
});

test('聊天默认激活并排在语音前面，空态提示发第一条消息', () => {
  const markup = render({ connected: true, messages: [] });

  assert.match(markup, /还没有消息/);
  assert.match(markup, /已连接/);
  assert.match(markup, /1 人在房间/);
  const chatIndex = markup.indexOf('聊天');
  const voiceIndex = markup.indexOf('语音');
  assert.ok(chatIndex >= 0 && voiceIndex > chatIndex, '聊天应在语音之前');
  assert.match(markup, /aria-selected="true"[^>]*>[\s\S]*?聊天/);
});

test('tab 与 panel 用 id/aria-controls 配对，且仅激活项进入 tab 序列', () => {
  const markup = render({ connected: true });
  const tabs = [...markup.matchAll(/<button[^>]*role="tab"[^>]*>/g)].map((match) => match[0]);
  const panels = [...markup.matchAll(/<div[^>]*role="tabpanel"[^>]*>/g)].map((match) => match[0]);

  assert.equal(tabs.length, 2);
  // 同一时刻只渲染激活 tab 对应的面板。
  assert.equal(panels.length, 1);
  for (const tag of tabs) {
    assert.match(tag, /id="[^"]+"/);
    assert.match(tag, /aria-controls="[^"]+"/);
  }
  assert.equal(tabs.filter((tag) => tag.includes('tabindex="0"')).length, 1);
  assert.equal(tabs.filter((tag) => tag.includes('tabindex="-1"')).length, 1);

  const activeTab = tabs.find((tag) => tag.includes('tabindex="0"'));
  const controls = activeTab ? /aria-controls="([^"]+)"/.exec(activeTab)?.[1] : undefined;
  assert.ok(controls, '激活 tab 缺少 aria-controls');
  assert.ok(panels[0]?.includes(`id="${controls}"`), '面板 id 未与激活 tab 配对');
  assert.match(panels[0] ?? '', /aria-labelledby="[^"]+"/);
});

test('观看端有历史消息时显示「加入前的消息」分隔，且按在线人数显示房间人数', () => {
  const ts = new Date(2026, 0, 2, 9, 5).getTime();
  const markup = render({
    role: 'viewer',
    localPeerId: 'peer-self',
    peerProfiles: {
      'peer-host': { name: '小鱼', avatar: '🦊' },
      'peer-two': { name: '访客-2048', avatar: '🐼' },
    },
    messages: [{ id: 'm1', fromPeerId: 'peer-host', ts, text: '历史消息' }],
  });
  assert.match(markup, /加入前的消息/);
  assert.match(markup, /3 人在房间/);
});

test('自己的消息昵称旁带「你」标签', () => {
  const ts = new Date(2026, 0, 2, 9, 5).getTime();
  const markup = render({
    role: 'sender',
    localPeerId: 'peer-self',
    localProfile: { name: '小鱼', avatar: '🐳' },
    messages: [{ id: 'm1', fromPeerId: 'peer-self', ts, text: '我发的' }],
  });
  assert.match(markup, /小鱼[\s\S]*?>你</);
});
test('formatClock 无效时间返回空串，并对时分补零', () => {
  assert.equal(formatClock(Number.NaN), '');
  const ts = new Date(2026, 0, 2, 9, 5).getTime();
  assert.equal(formatClock(ts), '09:05');
});

test('submitChatDraft 丢弃纯空白草稿，有效草稿原样发送后清空', () => {
  const sent: string[] = [];
  let draft = '未改动';
  submitChatDraft('   ', (text) => sent.push(text), (value) => (draft = value));
  assert.deepEqual(sent, [] as string[]);
  assert.equal(draft, '未改动');

  submitChatDraft('  hello  ', (text) => sent.push(text), (value) => (draft = value));
  assert.deepEqual(sent, ['  hello  ']);
  assert.equal(draft, '');
});

test('输入变更直接写入，Enter 发送而 Shift+Enter 不发送', () => {
  let nextDraft = '';
  handleDraftChange(
    (value) => (nextDraft = value),
    { target: { value: 'abc' } } as unknown as React.ChangeEvent<HTMLInputElement>
  );
  assert.equal(nextDraft, 'abc');

  const sent: string[] = [];
  let cleared = '';
  let prevented = false;
  const enterEvent = {
    key: 'Enter',
    shiftKey: false,
    preventDefault: () => {
      prevented = true;
    },
  } as unknown as React.KeyboardEvent<HTMLInputElement>;
  handleDraftKeyDown('hi', (text) => sent.push(text), (value) => (cleared = value), enterEvent);
  assert.deepEqual(sent, ['hi']);
  assert.equal(cleared, '');
  assert.equal(prevented, true);

  const shiftEnterEvent = {
    key: 'Enter',
    shiftKey: true,
    preventDefault: () => {
      prevented = true;
    },
  } as unknown as React.KeyboardEvent<HTMLInputElement>;
  handleDraftKeyDown('hi', (text) => sent.push(text), (value) => (cleared = value), shiftEnterEvent);
  assert.deepEqual(sent, ['hi']);
});
test('输入法组合中的 Enter 不发送（isComposing 与 keyCode 229 兜底）', () => {
  const sent: string[] = [];
  let cleared = 'x';
  let prevented = false;
  const base = () => ({
    key: 'Enter',
    shiftKey: false,
    preventDefault: () => {
      prevented = true;
    },
  });

  // 组合输入：isComposing=true，Enter 仅确认候选词，不提交
  handleDraftKeyDown('ni hao', (text: string) => { sent.push(text); }, (value: string) => { cleared = value; }, {
    ...base(),
    nativeEvent: { isComposing: true },
  } as unknown as React.KeyboardEvent<HTMLInputElement>);
  assert.deepEqual(sent, [] as string[]);
  assert.equal(cleared, 'x');
  assert.equal(prevented, true);

  // Safari 事件顺序：isComposing 缺失但 keyCode === 229(VK_PROCESSKEY) 时同样不提交
  handleDraftKeyDown('ni hao', (text: string) => { sent.push(text); }, (value: string) => { cleared = value; }, {
    ...base(),
    keyCode: 229,
  } as unknown as React.KeyboardEvent<HTMLInputElement>);
  assert.deepEqual(sent, [] as string[]);
  assert.equal(cleared, 'x');
});

test('语音 tab 接真实语音状态，不再显示「即将 / 通道尚未接通」占位', () => {
  const voice: RoomVoiceApi = {
    joined: false,
    muted: false,
    volume: 100,
    micVolume: 100,
    remoteMemberCount: 0,
    error: null,
    joinVoice: async () => {},
    leaveVoice: () => {},
    toggleMute: async () => {},
    setVolume: () => {},
    setMicVolume: () => {},
    attachConnection: () => {},
    reset: () => {},
  };
  const markup = render({ voice });

  assert.match(markup, /未加入/);
  assert.doesNotMatch(markup, /即将/);
  assert.doesNotMatch(markup, /语音通道尚未接通/);
  assert.doesNotMatch(markup, /下一阶段接入/);
});

test('语音页加入后底部是音量/静音/离开三个图标按钮，音量滑块默认不常驻 DOM', () => {
  const markup = render({ voice: makeVoice(), initialTab: 'voice' });
  // 三个圆形图标按钮，可访问名称齐全，title 与 aria-label 一致。
  assert.match(markup, /aria-label="音量设置"/);
  assert.match(markup, /title="音量设置"/);
  assert.match(markup, /aria-haspopup="dialog"/);
  assert.match(markup, /aria-label="静音"/);
  assert.match(markup, /title="静音"/);
  assert.match(markup, /aria-pressed="false"/);
  assert.match(markup, /aria-label="离开语音"/);
  assert.match(markup, /title="离开语音"/);
  // 浮层关闭时滑块卸载，页面里没有 role=slider，也没有占位容器。
  assert.equal((markup.match(/role="slider"/g) ?? []).length, 0);
  assert.doesNotMatch(markup, /type="range"/);
});

test('静音态下按钮切到「取消静音」且 aria-pressed 反映状态', () => {
  const markup = render({ voice: makeVoice({ muted: true }), initialTab: 'voice' });
  assert.match(markup, /aria-label="取消静音"/);
  assert.match(markup, /title="取消静音"/);
  assert.match(markup, /aria-pressed="true"/);
});

test('音量浮层打开态渲染 dialog 与麦克风/对方两条滑块，含百分比数值', () => {
  const markup = renderToStaticMarkup(
    React.createElement(VolumePopover, {
      voice: makeVoice({ micVolume: 80, volume: 120 }),
      left: 40,
      bottom: 200,
      reduceMotion: true,
    }),
  );
  assert.match(markup, /role="dialog"/);
  assert.match(markup, /aria-label="音量设置"/);
  // 带稳定属性，InteractionDrawer 靠它把浮层里的可聚焦元素并入 Tab 循环。
  assert.match(markup, /data-volume-portal/);
  assert.equal((markup.match(/role="slider"/g) ?? []).length, 2);
  assert.match(markup, /aria-label="我的麦克风音量"/);
  assert.match(markup, /aria-label="对方音量"/);
  assert.match(markup, /80%/);
  assert.match(markup, /120%/);
  // 品牌蓝填充与几何参数落到 WakeSlider 的样式变量上。
  assert.match(markup, /--ws-height:32px/);
});

test('浮层 Escape 只处理 Escape 且先 preventDefault，供抽屉据此跳过关闭', () => {
  const makeEvent = (key: string) => {
    const event = {
      key,
      defaultPrevented: false,
      preventDefault() {
        event.defaultPrevented = true;
      },
    };
    return event;
  };

  let closed = 0;
  const escape = makeEvent('Escape');
  assert.equal(
    handleVolumePopoverKeyDown(escape, () => {
      closed += 1;
    }),
    true,
  );
  // 捕获阶段先 preventDefault，InteractionDrawer 看到 defaultPrevented 就不会连带关抽屉。
  assert.equal(escape.defaultPrevented, true);
  assert.equal(closed, 1);

  // 其它键不拦、不关。
  const other = makeEvent('Tab');
  assert.equal(handleVolumePopoverKeyDown(other, () => {
    closed += 1;
  }), false);
  assert.equal(other.defaultPrevented, false);
  assert.equal(closed, 1);
});

test('音量浮层定位锚在按钮正上方，并左右夹在视口内', () => {
  // 居中：按钮中心对齐浮层中心，底边 = 视口高 - 按钮顶 + gap。
  assert.deepEqual(
    resolveVolumePopoverLayout({
      buttonRect: { left: 175, width: 40, top: 700 },
      viewportWidth: 390,
      viewportHeight: 844,
    }),
    { left: 70, bottom: 152 },
  );
  // 靠近右缘：右边界夹到 viewportWidth - 宽 - margin。
  assert.equal(
    resolveVolumePopoverLayout({
      buttonRect: { left: 360, width: 40, top: 700 },
      viewportWidth: 390,
      viewportHeight: 844,
    }).left,
    132,
  );
  // 靠近左缘：左边界夹到 margin。
  assert.equal(
    resolveVolumePopoverLayout({
      buttonRect: { left: 0, width: 40, top: 700 },
      viewportWidth: 390,
      viewportHeight: 844,
    }).left,
    8,
  );
});

test('resolveAuthor 区分本机、peerProfiles 命中与短 peerId 回退', () => {
  const localProfile = { name: '小鱼', avatar: '🐳' };
  assert.deepEqual(resolveAuthor('peer-self', 'peer-self', localProfile, {}, false), {
    mine: true,
    name: '小鱼',
    avatar: '🐳',
  });
  assert.deepEqual(
    resolveAuthor('peer-a', 'peer-self', localProfile, { 'peer-a': { name: '阿海', avatar: '🐬' } }, false),
    { mine: false, name: '阿海', avatar: '🐬' }
  );
  assert.deepEqual(resolveAuthor('peer-1234', 'peer-self', localProfile, {}, false), {
    mine: false,
    name: '观众-1234',
    avatar: '观',
  });
  assert.deepEqual(resolveAuthor('peer-1234', 'peer-self', localProfile, {}, true), {
    mine: false,
    name: '房主',
    avatar: '房',
  });
});

test('MemberRow 渲染头像昵称，自己带「你」标记', () => {
  const markup = renderToStaticMarkup(
    React.createElement(MemberRow, { avatar: '🐳', name: '小鱼', isSelf: true })
  );
  assert.match(markup, /🐳/);
  assert.match(markup, /小鱼/);
  assert.match(markup, /你/);
});

test('chrome="bare" 交给抽屉外壳：不带圆角/描边/阴影与 384px 最小高度', () => {
  const markup = render({ chrome: 'bare' });
  // 只看外层 <aside> 的 class：内部分隔线仍会有 border-slate-100。
  const asideTag = markup.slice(0, markup.indexOf('>'));

  assert.match(asideTag, /aria-label="房间聊天"/);
  assert.match(asideTag, /min-h-0/);
  assert.doesNotMatch(asideTag, /rounded-card/);
  assert.doesNotMatch(asideTag, /border-slate-100/);
  assert.doesNotMatch(asideTag, /shadow-card/);
  assert.doesNotMatch(asideTag, /min-h-96/);
  // 卡片态仍然是自带外框的白卡。
  assert.match(render().slice(0, render().indexOf('>')), /rounded-card/);
});
