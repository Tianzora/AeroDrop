import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHAT_HISTORY_FRAME_TYPE,
  CHAT_HISTORY_MAX_BYTES,
  createChatHistoryFrame,
  isChatHistoryFrame,
  readChatHistoryFrame,
} from './chatHistorySync.ts';
import { measureChatMessageBytes } from './chatCore.ts';

const message = (id: string, ts: number, text = 'hello') => ({
  id,
  fromPeerId: 'host',
  ts,
  text,
});

test('历史快照带 type，且不会和聊天文本帧混淆', () => {
  const frame = createChatHistoryFrame([message('a', 1)]);
  assert.equal(frame.type, CHAT_HISTORY_FRAME_TYPE);
  assert.ok(isChatHistoryFrame(frame));
  assert.equal(isChatHistoryFrame({ id: 'a', fromPeerId: 'h', ts: 1, text: 'x' }), false);
});

test('历史快照按 64KB 上限保留最近消息', () => {
  const bigText = 'x'.repeat(1000);
  const messages = Array.from({ length: 100 }, (_, index) => message(`m${index}`, index, bigText));
  const frame = createChatHistoryFrame(messages);
  const bytes = frame.messages.reduce((total, item) => total + measureChatMessageBytes(item), 0);
  assert.ok(bytes <= CHAT_HISTORY_MAX_BYTES);
  assert.equal(frame.messages[frame.messages.length - 1].id, 'm99');
  assert.ok(frame.messages.length < messages.length);
});

test('readChatHistoryFrame 丢弃畸形帧/重复 id 并遵守容量', () => {
  const frame = {
    type: CHAT_HISTORY_FRAME_TYPE,
    messages: [
      message('a', 1),
      { id: '', fromPeerId: 'host', ts: 2, text: 'bad' },
      message('a', 3, 'duplicate'),
      message('b', 4),
      message('c', 5),
    ],
  };
  const accepted = readChatHistoryFrame(frame, 2);
  assert.deepEqual(accepted.map((item) => item.id), ['a', 'b']);
  assert.equal(readChatHistoryFrame({ type: 'other', messages: [] }).length, 0);
  assert.equal(readChatHistoryFrame(null).length, 0);
});
