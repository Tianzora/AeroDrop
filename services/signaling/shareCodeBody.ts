// /api/share-code 的请求体读取：大小限制交给 limitedRequestBody，这里只负责 JSON 解析。
//
// 从 worker.ts 抽出来以便 node:test 覆盖（分块上传 / 无 body / 非法 JSON 都需要
// 失败场景断言）。

import { SHARE_CODE_MAX_BODY_BYTES } from '../shareCodeRegistry';
import { readLimitedBody } from './limitedRequestBody';

export type ShareCodeBodyResult =
  | { ok: true; tooLarge: false; value: unknown }
  | { ok: false; tooLarge: boolean };

export const readShareCodeBody = async (request: Request): Promise<ShareCodeBodyResult> => {
  const body = await readLimitedBody(request, SHARE_CODE_MAX_BODY_BYTES);
  if (!body.ok) return body;

  try {
    return { ok: true, tooLarge: false, value: JSON.parse(new TextDecoder().decode(body.bytes)) as unknown };
  } catch {
    return { ok: false, tooLarge: false };
  }
};
