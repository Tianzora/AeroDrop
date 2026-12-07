// 有上限的请求体读取：先看 Content-Length，再边读边限，超限立即取消。
//
// /api/share-code（4096 字节）与 /api/ping（64 字节）共用。没有 Content-Length
// 的分块上传也必须受限，否则调用方用超大 body 就能吃掉 Worker 内存。

export type LimitedBodyResult =
  | { ok: true; tooLarge: false; bytes: Uint8Array }
  | { ok: false; tooLarge: boolean };

export const readLimitedBody = async (request: Request, maxBytes: number): Promise<LimitedBodyResult> => {
  const contentLength = Number(request.headers.get('Content-Length') ?? '');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { ok: false, tooLarge: true };
  }

  if (!request.body) {
    return { ok: false, tooLarge: false };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, tooLarge: false };
  } finally {
    reader.releaseLock?.();
  }

  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, tooLarge: false, bytes };
};
