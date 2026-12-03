import { CHAT_CONFIG } from '../../constants/chat';
import {
  measureChatMessageBytes,
  normalizeChatMessage,
  type ChatMessage,
} from './chatCore';

/**
 * 晚加入观众的历史快照帧。
 *
 * 房主在 room DataChannel 打开时发送一次当前聊天历史；观众端只接受来自房主
 * （room host）的这类帧。它是控制帧（带 type、无 text），不会进入聊天限流。
 * 单帧限制在 64KB 内，避免超过 SCTP DataChannel 常见的单报文上限；超限时保留
 * 最近的消息，因为晚加入者更需要上下文而不是最旧的寒暄。
 */
export const CHAT_HISTORY_FRAME_TYPE = 'chat-history' as const;
export const CHAT_HISTORY_MAX_BYTES = 64 * 1024;

export interface ChatHistoryFrame {
  type: typeof CHAT_HISTORY_FRAME_TYPE;
  messages: ChatMessage[];
}

/** 创建历史快照帧：从最新往旧装箱，超过字节上限即停。 */
export function createChatHistoryFrame(messages: readonly ChatMessage[]): ChatHistoryFrame {
  const kept: ChatMessage[] = [];
  let bytes = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const size = measureChatMessageBytes(message);
    if (kept.length > 0 && bytes + size > CHAT_HISTORY_MAX_BYTES) break;
    kept.unshift(message);
    bytes += size;
  }
  return { type: CHAT_HISTORY_FRAME_TYPE, messages: kept };
}

export function isChatHistoryFrame(value: unknown): value is ChatHistoryFrame {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { type?: unknown; messages?: unknown };
  return candidate.type === CHAT_HISTORY_FRAME_TYPE && Array.isArray(candidate.messages);
}

/**
 * 校验并截取历史快照：逐条 normalize、去重、最多取环形缓冲容量条。
 * 返回可直接交给 ChatSession.mergeHistory 的消息数组。
 */
export function readChatHistoryFrame(
  value: unknown,
  capacity: number = CHAT_CONFIG.RING_BUFFER_CAPACITY,
): ChatMessage[] {
  if (!isChatHistoryFrame(value)) return [];
  const limit = Math.max(1, Math.floor(capacity));
  const seen = new Set<string>();
  const messages: ChatMessage[] = [];
  for (const item of value.messages) {
    const message = normalizeChatMessage(item);
    if (!message || seen.has(message.id)) continue;
    seen.add(message.id);
    messages.push(message);
    if (messages.length >= limit) break;
  }
  return messages;
}
