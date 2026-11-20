import test from 'node:test';
import assert from 'node:assert/strict';

import { CHAT_CONFIG } from '../../constants/chat.ts';
import {
  ChatSession,
  SlidingWindowRateLimiter,
  measureChatMessageBytes,
  normalizeChatMessage,
} from './chatCore.ts';

const big = { rateLimitMaxMessages: 100000, rateLimitWindowMs: 10_000_000 };

test('chat constants expose the agreed boundaries', () => {
  assert.equal(CHAT_CONFIG.MAX_MESSAGE_BYTES, 2048);
  assert.equal(CHAT_CONFIG.RING_BUFFER_CAPACITY, 1000);
  assert.equal(CHAT_CONFIG.CHANNEL_LABEL, 'aero-room');
});

test('ring buffer truncates to 1000, dropping the oldest first', () => {
  const session = new ChatSession({ ...big, now: () => 1 });
  for (let i = 0; i < 1005; i += 1) {
    const accepted = session.receive({ id: `m${i}`, fromPeerId: 'p', ts: 1, text: 'x' }, 'p');
    assert.ok(accepted, `message ${i} should be accepted`);
  }
  const messages = session.getMessages();
  assert.equal(messages.length, 1000);
  assert.equal(messages[0].id, 'm5');
  assert.equal(messages[messages.length - 1].id, 'm1004');
});

test('duplicate ids are deduplicated and do not grow the buffer', () => {
  const session = new ChatSession({ ...big, now: () => 1 });
  assert.ok(session.receive({ id: 'dup', fromPeerId: 'p', ts: 1, text: 'hello' }, 'p'));
  assert.equal(session.receive({ id: 'dup', fromPeerId: 'p', ts: 1, text: 'hello again' }, 'p'), null);
  assert.equal(session.getMessages().length, 1);
  assert.equal(session.getMessages()[0].text, 'hello');
});

test('per-peer rate limit blocks flooding but leaves other peers unaffected', () => {
  let clock = 0;
  const session = new ChatSession({ rateLimitMaxMessages: 3, rateLimitWindowMs: 10_000, now: () => clock });
  for (let i = 0; i < 3; i += 1) {
    assert.ok(session.receive({ id: `a${i}`, fromPeerId: 'peerA', ts: 1, text: 'x' }, 'peerA'), `a${i} allowed`);
  }
  assert.equal(session.receive({ id: 'a3', fromPeerId: 'peerA', ts: 1, text: 'x' }, 'peerA'), null, '4th blocked');
  assert.ok(session.receive({ id: 'b0', fromPeerId: 'peerB', ts: 1, text: 'x' }, 'peerB'), 'peerB still allowed');
  clock = 10_001;
  assert.ok(session.receive({ id: 'a4', fromPeerId: 'peerA', ts: 1, text: 'x' }, 'peerA'), 'window slid forward');
});

test('oversize messages are dropped on receive and compose', () => {
  let n = 0;
  const session = new ChatSession({
    ...big,
    maxMessageBytes: 200,
    maxTextLength: 5000,
    localPeerId: 'me',
    createId: () => `id-${n++}`,
    now: () => 1,
  });
  const longText = 'a'.repeat(400);
  assert.equal(session.receive({ id: 'big', fromPeerId: 'p', ts: 1, text: longText }, 'p'), null);
  assert.equal(session.getMessages().length, 0, 'oversize receive not buffered');
  assert.equal(session.compose(longText), null, 'oversize compose rejected');
  assert.equal(session.getMessages().length, 0, 'oversize compose not buffered');
});

test('malformed frames are dropped without throwing', () => {
  const session = new ChatSession({ ...big, now: () => 1 });
  assert.equal(session.receive('not json', 'p'), null);
  assert.equal(session.receive('{"id":', 'p'), null);
  assert.equal(session.receive(null, 'p'), null);
  assert.equal(session.receive({}, 'p'), null);
  assert.equal(session.receive({ id: '', fromPeerId: 'p', ts: 1, text: 'x' }, 'p'), null);
  assert.equal(session.receive({ id: 'x', fromPeerId: 'p', ts: 'nope', text: 'x' }, 'p'), null);
  assert.equal(session.receive({ id: 'x', fromPeerId: 'p', ts: 1, text: '' }, 'p'), null);
  assert.equal(session.getMessages().length, 0);
});

test('mergeHistory 按 id 去重并按时间正序补齐房主历史', () => {
  let n = 0;
  const session = new ChatSession({
    ...big,
    localPeerId: 'viewer',
    createId: () => `local-${n++}`,
    now: () => 3000,
  });
  // 晚加入者本地先发了一句，随后才收到房主的历史快照。
  assert.ok(session.compose('我先说的'));
  const added = session.mergeHistory([
    { id: 'h2', fromPeerId: 'host', ts: 2000, text: '第二条历史' },
    { id: 'h1', fromPeerId: 'host', ts: 1000, text: '第一条历史' },
    { id: 'h2', fromPeerId: 'host', ts: 2000, text: '重复帧' },
  ]);
  assert.equal(added, 2);
  assert.deepEqual(
    session.getMessages().map((message) => message.id),
    ['h1', 'h2', 'local-0'],
  );
  assert.equal(session.mergeHistory([
    { id: 'h1', fromPeerId: 'host', ts: 1000, text: '第一条历史' },
  ]), 0);
});

test('mergeHistory 丢弃畸形/超限帧且不触发限流', () => {
  const session = new ChatSession({
    ...big,
    rateLimitMaxMessages: 1,
    rateLimitWindowMs: 10_000_000,
    maxMessageBytes: 200,
    maxTextLength: 5000,
    now: () => 1,
  });
  const added = session.mergeHistory([
    { id: '', fromPeerId: 'host', ts: 1, text: 'bad' } as never,
    { id: 'big', fromPeerId: 'host', ts: 1, text: 'a'.repeat(400) },
    { id: 'ok', fromPeerId: 'host', ts: 2, text: 'ok' },
  ]);
  assert.equal(added, 1);
  assert.equal(session.getMessages().length, 1);
  // 限流额度未被历史快照消耗，正常 receive 仍然通过第一条。
  assert.ok(session.receive({ id: 'live', fromPeerId: 'host', ts: 3, text: 'live' }, 'host'));
});

test('compose rejects empty/whitespace text', () => {
  const session = new ChatSession({ ...big, localPeerId: 'me', now: () => 1 });
  assert.equal(session.compose(''), null);
  assert.equal(session.compose('   '), null);
  assert.equal(session.getMessages().length, 0);
});

test('normalizeChatMessage and byte measurement agree on shape', () => {
  const normalized = normalizeChatMessage({ id: 'i', fromPeerId: 'p', ts: 5, text: 'ok' });
  assert.deepEqual(normalized, { id: 'i', fromPeerId: 'p', ts: 5, text: 'ok' });
  assert.ok(measureChatMessageBytes(normalized!) > 0);
});

test('SlidingWindowRateLimiter resets and forgets', () => {
  const limiter = new SlidingWindowRateLimiter(2, 1000);
  assert.ok(limiter.allow('p', 10));
  assert.ok(limiter.allow('p', 20));
  assert.equal(limiter.allow('p', 30), false);
  limiter.forget('p', 30);
  assert.ok(limiter.allow('p', 30));
  limiter.reset('p');
  assert.ok(limiter.allow('p', 40));
});

test('receive 用连接身份盖章：载荷里的 fromPeerId 被忽略', () => {
  const session = new ChatSession({ ...big, now: () => 1 });
  const message = session.receive(
    { id: 'forged', fromPeerId: 'attacker-chosen', ts: 1, text: 'hello' },
    'real-connection-peer',
  );
  assert.ok(message);
  assert.equal(message.fromPeerId, 'real-connection-peer');
  assert.equal(session.getMessages()[0].fromPeerId, 'real-connection-peer');
});

test('限流按真实连接身份计数：伪造 fromPeerId 不能绕开配额', () => {
  const session = new ChatSession({ rateLimitMaxMessages: 1, rateLimitWindowMs: 10_000, now: () => 1 });
  assert.ok(session.receive({ id: 'a', fromPeerId: 'fake-1', ts: 1, text: 'x' }, 'conn-A'));
  assert.equal(session.receive({ id: 'b', fromPeerId: 'fake-2', ts: 1, text: 'x' }, 'conn-A'), null);
  assert.ok(session.receive({ id: 'c', fromPeerId: 'fake-1', ts: 1, text: 'x' }, 'conn-B'));
});

test('receive 拒绝空的可信连接身份', () => {
  const session = new ChatSession({ ...big, now: () => 1 });
  assert.equal(session.receive({ id: 'x', fromPeerId: 'p', ts: 1, text: 'x' }, ''), null);
  assert.equal(session.receive({ id: 'y', fromPeerId: 'p', ts: 1, text: 'x' }, '   '), null);
  assert.equal(session.getMessages().length, 0);
});