// SignalingHub 编排层的契约测试：直接构造 Durable Object 并走真实的 fetch 分支。
//
// 之前 worker.ts 从未被测试 import（它依赖 Workers 运行时），于是「注册顺序」「名额回滚」
// 「503 升级失败」「预算 429」这些只有读代码才能确认。这里用最小替身补上：
// - `cloudflare:workers` 由 scripts/test-stubs/cloudflare-workers.mjs 提供；
// - `WebSocketPair` / 带 webSocket 的 101 Response 由本文件注入全局；
// - `ctx.storage.sql` 接真实 node:sqlite（语句本身可执行，不是 fake）。
//
// 替身语义按真实 Workers 收紧：101 响应必须带 webSocket，未 acceptWebSocket 的 socket
// 不允许 send——否则「先 send 后 accept」「101 漏了 webSocket」这类回归会被静默放过。
// 仍然不覆盖：真实 hibernation 恢复（构造期从 attachment 还原 session）与多 isolate 的
// 调度时序。
//
// 投递相关的用例在拿不到内部状态时一律断言「可观测结果」：目标 socket 收到了什么、
// 调用方 socket 收到了什么、SQLite 里的槽位行、以及 console 里的 signaling_metric 行。

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createSqlite } from '../../scripts/test-stubs/sqlite-adapter.ts';
import {
  SIGNALING_QUOTA_UNAVAILABLE_RETRY_AFTER_SECONDS,
  SIGNALING_SHARE_CODE_LOOKUP_UNAVAILABLE_RETRY_AFTER_SECONDS,
} from '../../constants/signaling';
import {
  SIGNALING_OFFER_RATE_LIMIT,
  SIGNALING_SESSION_SLOT_REFRESH_MS,
  SIGNALING_SESSION_SLOT_TTL_MS,
} from '../../constants/signaling.ts';
import { MAX_SIGNALING_MESSAGES_PER_WINDOW } from '../signalingRateLimitPolicy.ts';
import { rendezvousShardIndex } from './shardRouting.ts';
import {
  applySessionSlotRelease,
  applySessionSlotReplaceCommit,
  applySessionSlotReserve,
  applySessionSlotRenew,
} from './sessionStore.ts';
import {
  WS_BASE_PROTOCOL,
  WS_CREDENTIAL_PROTOCOL_PREFIX,
  encodeWsCredentials,
} from './wsCredentialTransport.ts';

type Sent = { data: string };

class FakeSocket {
  readyState = 1;
  /** ctx.acceptWebSocket 是否已经认领过这条 socket。 */
  accepted = false;
  readonly sent: Sent[] = [];
  closed: { code: number; reason: string } | null = null;
  private attachment: unknown = null;

  markAccepted(): void {
    this.accepted = true;
  }

  send(data: string): void {
    // Workers 只允许向 acceptWebSocket 认领过的 socket 发帧。替身照此拒绝，
    // 「先 send 后 accept」的顺序回归才会变红而不是静默通过。
    if (!this.accepted) throw new Error('FakeSocket.send called before acceptWebSocket');
    // 测试钩子：模拟 registered 帧投递失败（客户端在 accept 后立刻断开）。
    if (FakeSocket.failSend?.(data)) throw new Error('FakeSocket.send failed (test hook)');
    this.sent.push({ data });
  }

  /** 返回 true 的帧按发送失败处理；用完必须置回 null。 */
  static failSend: ((data: string) => boolean) | null = null;

  close(code: number, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closed = { code, reason };
  }

  serializeAttachment(value: unknown): void {
    this.attachment = value;
  }

  deserializeAttachment(): unknown {
    return this.attachment;
  }

  messages(): Record<string, unknown>[] {
    return this.sent.map(({ data }) => JSON.parse(data) as Record<string, unknown>);
  }

  lastMessage(): Record<string, unknown> | null {
    const all = this.messages();
    return all[all.length - 1] ?? null;
  }
}

// WebSocketPair[0] 是客户端、[1] 是服务端；DO 只在服务端 send/close，所以断言必须拿到 [1]。
const serverByClient = new WeakMap<FakeSocket, FakeSocket>();

class FakeWebSocketPair {
  0: FakeSocket;
  1: FakeSocket;

  constructor() {
    this[0] = new FakeSocket();
    this[1] = new FakeSocket();
    serverByClient.set(this[0], this[1]);
  }
}

/** 读 close code 走函数：直接 `socket.closed?.code` 会被前面 `assert.equal(socket.closed, null)` 收窄成 never。 */
const closedCode = (socket: FakeSocket): number | undefined => socket.closed?.code;

const serverOf = (client: FakeSocket | null | undefined): FakeSocket => {
  assert.ok(client, 'expected a client socket in the 101 response');
  const server = serverByClient.get(client);
  assert.ok(server, 'expected the paired server socket');
  return server;
};

// Workers 的 101 响应带 `webSocket` 字段；Node 的 Response 拒绝 101 状态码。
class FakeResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly webSocket: FakeSocket | null;
  readonly bodyText: string | null;

  constructor(body: string | null, init: { status?: number; headers?: Record<string, string>; webSocket?: FakeSocket } = {}) {
    this.status = init.status ?? 200;
    this.headers = new Headers(init.headers);
    this.webSocket = init.webSocket ?? null;
    this.bodyText = body;
    // 真正的 Workers 里 101 必须携带 webSocket，否则这次升级不会被当成 WS 请求投递。
    if (this.status === 101 && this.webSocket === null) {
      throw new Error('101 response is missing webSocket');
    }
    if (this.status === 101 && this.bodyText !== null) {
      throw new Error('101 response must not carry a body');
    }
  }

  static json(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): FakeResponse {
    return new FakeResponse(JSON.stringify(body), init);
  }

  get ok(): boolean {
    return this.status >= 200 && this.status < 300;
  }

  async json(): Promise<unknown> {
    return this.bodyText === null ? null : (JSON.parse(this.bodyText) as unknown);
  }
}

const installWorkerGlobals = (): (() => void) => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const previousPair = globals.WebSocketPair;
  const previousResponse = globals.Response;
  globals.WebSocketPair = FakeWebSocketPair;
  globals.Response = FakeResponse;
  return () => {
    globals.WebSocketPair = previousPair;
    globals.Response = previousResponse;
  };
};

const restores: (() => void)[] = [];
const previousConsoleLog = console.log;
const previousConsoleWarn = console.warn;

test.after(() => {
  // 每个 createHub 都装了全局替身（WebSocketPair/Response 与 console）。不收回会污染
  // 同进程后续测试文件：那里看到的 101 Response 会变成 FakeResponse。
  while (restores.length > 0) restores.pop()?.();
  console.log = previousConsoleLog;
  console.warn = previousConsoleWarn;
});

type RpcCall = { shardName: string; url: string; body: unknown };
type RpcResult = { status: number; body: unknown };

const SHARE_CODE_LOOKUP_URL = '/internal/lookup-share-codes';

/**
 * 分片模式下未声明口令回源的默认答复：「确认查无记录」。
 *
 * 这条查询现在是 fail closed 的（失败 ⇒ 升级 503），所以没写 stub 的用例会在
 * 升级阶段就被挡住、看不到自己真正要测的东西。默认答复按请求条数返回 null。
 * 要验证查询失败/命中路径的用例传 `shareCodeLookup: 'stub'` 自己接管。
 */
const missShareCodeLookups = (call: RpcCall): RpcResult => {
  const lookups = (call.body as { lookups?: unknown[] } | null)?.lookups;
  const count = Array.isArray(lookups) ? lookups.length : 0;
  return { status: 200, body: { records: Array.from({ length: count }, () => null) } };
};

/** 建一个 hub：ctx 暴露 sqlite、已接受 socket 列表、waitUntil 收集器与遥测捕获。 */
const createHub = async (overrides: {
  maxSessions?: string;
  shardCount?: string;
  shardName?: string;
  /**
   * 分片数 > 1 时 shard 0 之外的 DO 替身；不传时跨片 RPC 会直接抛错（RPC 失败路径）。
   * `respond` 可以返回 promise：交错竞态用例需要在 RPC 在途期间启动另一个注册。
   */
  signalingHub?: { respond: (call: RpcCall) => RpcResult | Promise<RpcResult> };
  /**
   * 口令回源的应答方式。`miss`（默认）由测试骨架统一回「确认查无记录」，
   * `stub` 表示用例自己在 `respond` 里处理（命中记录、500、抛错等）。
   */
  shareCodeLookup?: 'miss' | 'stub';
  /** 模拟 DO 唤醒：构造前 ctx.getWebSockets() 里已经有 socket，attachment 是唯一状态来源。 */
  restored?: { socket: FakeSocket; attachment: Record<string, unknown> }[];
} = {}) => {
  restores.push(installWorkerGlobals());

  // 遥测走 console.log；测试里既静音（避免 500+ 行噪声）又留档（用于断言指标）。
  const logs: string[] = [];
  const record = (prefix: string) => (...args: unknown[]) => {
    logs.push(prefix + args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
  };
  console.log = record('');
  console.warn = record('warn ');

  const db = new DatabaseSync(':memory:');
  const sockets: FakeSocket[] = [];
  const pending: Promise<unknown>[] = [];
  const rpcCalls: RpcCall[] = [];
  const shardName = overrides.shardName ?? 'global-signaling-hub';

  const ctx = {
    storage: { sql: createSqlite(db) },
    id: { name: shardName, toString: () => shardName },
    getWebSockets: () => sockets,
    acceptWebSocket: (socket: FakeSocket) => {
      socket.markAccepted();
      sockets.push(socket);
    },
    // 投递链、名额释放、槽位续期都挂在 waitUntil 上；收集起来由 settle() 等干净。
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(Promise.resolve(promise).catch(() => {}));
    },
  };
  const env: Record<string, unknown> = {
    SIGNALING_SHARD_COUNT: overrides.shardCount ?? '1',
    SIGNALING_MAX_SESSIONS_PER_CLIENT: overrides.maxSessions ?? '12',
  };
  if (overrides.signalingHub) {
    const respond = overrides.signalingHub.respond;
    env.SIGNALING_HUB = {
      idFromName: (name: string) => name,
      get: (targetShardName: string) => ({
        fetch: async (request: Request) => {
          const text = await request.text();
          const call: RpcCall = {
            shardName: targetShardName,
            url: request.url,
            body: text ? (JSON.parse(text) as unknown) : null,
          };
          rpcCalls.push(call);
          const result =
            overrides.shareCodeLookup !== 'stub' && call.url.endsWith(SHARE_CODE_LOOKUP_URL)
              ? missShareCodeLookups(call)
              : await respond(call);
          return {
            ok: result.status >= 200 && result.status < 300,
            status: result.status,
            async json() {
              return result.body;
            },
          };
        },
      }),
    };
  }

  // 唤醒还原发生在构造函数里，所以必须在 new 之前把 socket 放进 getWebSockets()。
  for (const restoredSocket of overrides.restored ?? []) {
    restoredSocket.socket.markAccepted();
    restoredSocket.socket.serializeAttachment(restoredSocket.attachment);
    sockets.push(restoredSocket.socket);
  }

  const { SignalingHub } = await import('../../src/signalingHub.ts');
  const hub = new SignalingHub(ctx as never, env as never);

  /** 等所有 waitUntil 尾巴跑完（跨片投递链、槽位释放/续期）。 */
  const settle = async (): Promise<void> => {
    for (let guard = 0; guard < 10 && pending.length > 0; guard += 1) {
      await Promise.all(pending.splice(0));
    }
  };

  const metrics = (): { event: string; [key: string]: unknown }[] =>
    logs
      .filter((line) => line.startsWith('signaling_metric '))
      .map((line) => JSON.parse(line.slice('signaling_metric '.length)) as { event: string; [key: string]: unknown });

  return { hub, db, sockets, env, logs, metrics, rpcCalls, settle };
};

type Hub = Awaited<ReturnType<typeof createHub>>['hub'];

const upgrade = (
  hub: Hub,
  query: string,
  clientIp: string,
  extraHeaders: Record<string, string> = {}
): Promise<FakeResponse> => {
  const request = new Request(`https://drop.test/ws-signaling?${query}`, {
    headers: {
      Upgrade: 'websocket',
      Origin: 'https://drop.test',
      'CF-Connecting-IP': clientIp,
      ...extraHeaders,
    },
  });
  return (hub as { fetch(request: Request): Promise<Response> }).fetch(request) as unknown as Promise<FakeResponse>;
};

const sendFrame = (hub: Hub, socket: FakeSocket, frame: Record<string, unknown>): Promise<void> =>
  hub.webSocketMessage(socket as never, JSON.stringify(frame));

const hash = (char: string): string => char.repeat(64);

const callShareCodeStore = (
  created: Awaited<ReturnType<typeof createHub>>,
  body: Record<string, unknown>
): Promise<Response> =>
  (created.hub as { fetch(request: Request): Promise<Response> }).fetch(
    new Request('https://signaling.internal/internal/share-codes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );

/**
 * 通过真实信令握手给 peerId 建立会话绑定，返回注册帧签发的 sessionProof ——
 * 也就是创建口令时必须出示的归属证明。
 */
const establishShareCodeOwnership = async (
  created: Awaited<ReturnType<typeof createHub>>,
  peerId: string,
  secretHashChar: string
): Promise<string> => {
  const accepted = await upgrade(
    created.hub,
    `peerId=${peerId}&sessionSecretHash=${hash(secretHashChar)}`,
    '203.0.113.60'
  );
  assert.equal(accepted.status, 101);
  await created.settle();
  const registered = serverOf(accepted.webSocket).lastMessage() as {
    type?: string;
    sessionProof?: string;
  } | null;
  assert.equal(registered?.type, 'registered');
  const sessionProof = registered?.sessionProof;
  assert.match(sessionProof ?? '', /^[0-9a-f]{64}$/);
  return sessionProof as string;
};

const readSlotRows = (
  db: DatabaseSync
): { slot_id: string; client_key: string; release_token: string; expires_at: number }[] =>
  db
    .prepare('SELECT slot_id, client_key, release_token, expires_at FROM signaling_session_slots')
    .all() as unknown as {
    slot_id: string;
    client_key: string;
    release_token: string;
    expires_at: number;
  }[];

/** 找一个 rendezvous 到指定分片的 peerId：分片路由是确定性的，不能靠猜。 */
const peerIdOnShard = (shard: number, prefix: string): string => {
  for (let index = 0; index < 1000; index += 1) {
    const candidate = `${prefix}${String(index).padStart(2, '0')}`;
    if (rendezvousShardIndex(candidate, 2) === shard) return candidate;
  }
  throw new Error(`no peerId routes to shard ${shard}`);
};

test('首次注册换发 proof，注册帧在 accept 之后到达；摘要非法在握手阶段就被拒', async () => {
  const { hub } = await createHub();

  const accepted = await upgrade(hub, 'peerId=AERO-HUB00001', '203.0.113.10', {});
  assert.equal(accepted.status, 101);
  const server = serverOf(accepted.webSocket);
  assert.equal(server.accepted, true, '101 返回前必须已经 acceptWebSocket');

  // 初始注册不带摘要时保持历史行为：不签发 proof（文件传输/观众走这条）。
  assert.equal(server.lastMessage()?.type, 'registered');
  assert.equal(server.lastMessage()?.sessionProof, undefined);
  assert.equal(server.closed, null);

  const invalidHash = await upgrade(hub, `peerId=AERO-HUB00002&sessionSecretHash=${'z'.repeat(64)}`, '203.0.113.10');
  assert.equal(invalidHash.status, 400, '摘要格式错应该在握手阶段拒绝，不进会话表');

  const invalidProof = await upgrade(hub, `peerId=AERO-HUB00003&sessionProof=${'q'.repeat(64)}`, '203.0.113.10');
  assert.equal(invalidProof.status, 400);
});

test('绑定过摘要的会话：不带 proof 的同 peerId 接管被拒并关闭 4010，旧 socket 继续存活', async () => {
  const { hub } = await createHub();

  const owner = serverOf(
    (await upgrade(hub, `peerId=AERO-HUB10001&sessionSecretHash=${hash('a')}`, '203.0.113.11')).webSocket
  );
  const registered = owner.lastMessage() as { type: string; sessionProof?: string };
  assert.equal(registered.type, 'registered');
  assert.match(registered.sessionProof ?? '', /^[0-9a-f]{64}$/);

  const attacker = await upgrade(hub, 'peerId=AERO-HUB10001', '203.0.113.12');
  assert.equal(attacker.status, 101, '拒绝也要先 accept，才能回一帧 error');
  const attackerServer = serverOf(attacker.webSocket);
  assert.equal(attackerServer.lastMessage()?.code, 'session-conflict');
  assert.equal(closedCode(attackerServer), 4010, 'session-conflict 必须是终态 close code');
  assert.equal(owner.closed, null, '拒绝接管不能影响在位的分享者');

  // 带当前 proof 的接管成功，并轮换出新 proof。
  const rotated = serverOf(
    (await upgrade(hub, `peerId=AERO-HUB10001&sessionProof=${registered.sessionProof}`, '203.0.113.12')).webSocket
  );
  const rotatedFrame = rotated.lastMessage() as { type: string; sessionProof?: string };
  assert.equal(rotatedFrame.type, 'registered');
  assert.notEqual(rotatedFrame.sessionProof, registered.sessionProof);
  assert.equal(closedCode(owner), 4011, '被顶替的旧 socket 收到 unavailable-id 终态');
});

test('超过每 IP 会话上限时回 4029，且失败不会吃掉名额', async () => {
  const { hub } = await createHub({ maxSessions: '1' });

  const first = serverOf((await upgrade(hub, 'peerId=AERO-HUB20001', '203.0.113.20')).webSocket);
  assert.equal(first.lastMessage()?.type, 'registered');

  const second = await upgrade(hub, 'peerId=AERO-HUB20002', '203.0.113.20');
  const secondServer = serverOf(second.webSocket);
  const rejection = secondServer.lastMessage() as { code?: string; limit?: string } | null;
  assert.equal(rejection?.code, 'rate-limited');
  // 会话名额拒绝必须标 limit=session：观众侧不能把它显示成「60 秒后可重试」——
  // 名额被同出口别的标签页占着，等多久都不会好。
  assert.equal(rejection?.limit, 'session');
  assert.equal(closedCode(secondServer), 4029);

  // 不同出口 IP 不受影响。
  const other = serverOf((await upgrade(hub, 'peerId=AERO-HUB20003', '203.0.113.21')).webSocket);
  assert.equal(other.lastMessage()?.type, 'registered');
});

test('握手预算按出口 IP 生效：超限回 429 + Retry-After，且不建立 socket', async () => {
  const { hub } = await createHub();

  for (let index = 0; index < 20; index += 1) {
    const response = await upgrade(hub, `peerId=AERO-BUDGET0${index}`, '203.0.113.30');
    assert.equal(response.status, 101, `第 ${index + 1} 次握手应放行`);
  }

  const limited = await upgrade(hub, 'peerId=AERO-BUDGETOVER', '203.0.113.30');
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('Retry-After')) >= 1);

  // 预算只按出口 IP 分桶，别的 IP 不受牵连。
  const otherIp = await upgrade(hub, 'peerId=AERO-BUDGETOTHER', '203.0.113.31');
  assert.equal(otherIp.status, 101);
});

test('分享口令缺失时的旧 peerId 被 4009 拒绝，且不会进入会话表', async () => {
  const { hub } = await createHub();

  const legacy = serverOf((await upgrade(hub, 'peerId=aerodrop-1234', '203.0.113.40')).webSocket);
  assert.equal(legacy.lastMessage()?.code, 'invalid-id');
  assert.equal(closedCode(legacy), 4009);

  // 拒绝路径没有占用名额/绑定：同 IP 的合法注册仍然成功。
  const fresh = serverOf((await upgrade(hub, 'peerId=AERO-HUB40001', '203.0.113.40')).webSocket);
  assert.equal(fresh.lastMessage()?.type, 'registered');
});

test('webSocketMessage：offer 只投到目标的 server socket，目标离线时回 peer-unavailable', async () => {
  const { hub, settle } = await createHub();

  const sender = serverOf((await upgrade(hub, 'peerId=AERO-DELIV000A', '203.0.113.50')).webSocket);
  const target = serverOf((await upgrade(hub, 'peerId=AERO-DELIV000B', '203.0.113.50')).webSocket);
  assert.equal(sender.lastMessage()?.type, 'registered');
  assert.equal(target.lastMessage()?.type, 'registered');
  assert.equal(sender.accepted, true, '未 acceptWebSocket 的 socket 连 registered 帧都发不出去');

  const senderFramesBefore = sender.sent.length;
  await sendFrame(hub, sender, {
    type: 'offer',
    targetPeerId: 'AERO-DELIV000B',
    connectionId: 'conn-1',
    kind: 'data',
    sdp: 'v=0',
  });
  await settle();

  const delivered = target.lastMessage();
  assert.equal(delivered?.type, 'offer', 'B 的 server socket 必须收到这条 offer');
  assert.equal(delivered?.sourcePeerId, 'AERO-DELIV000A', '投递时必须补上来源 peerId');
  assert.equal(delivered?.connectionId, 'conn-1');
  assert.equal(sender.sent.length, senderFramesBefore, '发送方不该收到自己发出的帧');

  await sendFrame(hub, sender, {
    type: 'offer',
    targetPeerId: 'AERO-OFFLINE01',
    connectionId: 'conn-2',
    kind: 'data',
  });
  await settle();

  assert.equal(sender.sent.length, senderFramesBefore + 1, '目标离线只回一帧 error');
  const error = sender.lastMessage();
  assert.equal(error?.type, 'error');
  assert.equal(error?.code, 'peer-unavailable');
  assert.equal(error?.connectionId, 'conn-2', 'peer-unavailable 必须带回原 connectionId');
  assert.equal(error?.targetPeerId, 'AERO-OFFLINE01');
});

test('webSocketClose：只释放自己的席位，另一个 socket 的 sessionsByPeer 条目不能被误删', async () => {
  const { hub, settle } = await createHub({ maxSessions: '2' });

  const closed = serverOf((await upgrade(hub, 'peerId=AERO-CLOSE00A', '203.0.113.51')).webSocket);
  const kept = serverOf((await upgrade(hub, 'peerId=AERO-CLOSE00B', '203.0.113.51')).webSocket);

  hub.webSocketClose(closed as never);
  await settle();

  const third = serverOf((await upgrade(hub, 'peerId=AERO-CLOSE00C', '203.0.113.51')).webSocket);
  assert.equal(third.lastMessage()?.type, 'registered', '关闭一条会话后应刚好回收一个席位');

  const fourth = await upgrade(hub, 'peerId=AERO-CLOSE00D', '203.0.113.51');
  assert.equal(
    serverOf(fourth.webSocket).lastMessage()?.code,
    'rate-limited',
    '一次关闭只能回收一个席位，不能把仍在位的会话一起算掉'
  );

  await sendFrame(hub, third, { type: 'offer', targetPeerId: 'AERO-CLOSE00B', connectionId: 'keep-b', kind: 'data' });
  await settle();
  assert.equal(kept.lastMessage()?.type, 'offer', 'A 的关闭事件不能删掉 B 的 sessionsByPeer 条目');
  assert.equal(kept.closed, null);

  await sendFrame(hub, third, { type: 'offer', targetPeerId: 'AERO-CLOSE00A', connectionId: 'gone-a', kind: 'data' });
  await settle();
  assert.equal(
    third.lastMessage()?.code,
    'peer-unavailable',
    '已关闭的 socket 必须已经从 sessionsByPeer 里移除'
  );
});

test('被顶替的旧 socket 关闭时不影响新会话：席位/槽位不重复释放，sessionsByPeer 不被删', async () => {
  const { hub, db, settle } = await createHub({ shardCount: '2', maxSessions: '1' });

  const owner = serverOf(
    (await upgrade(hub, `peerId=AERO-TAKEOV01&sessionSecretHash=${hash('b')}`, '203.0.113.52')).webSocket
  );
  const proof = (owner.lastMessage() as { sessionProof?: string }).sessionProof;
  assert.match(proof ?? '', /^[0-9a-f]{64}$/);

  const replacement = serverOf(
    (await upgrade(hub, `peerId=AERO-TAKEOV01&sessionProof=${proof}`, '203.0.113.52')).webSocket
  );
  assert.equal(closedCode(owner), 4011, '接管先由 fetch 完成，旧 socket 收到 unavailable-id');
  assert.equal(replacement.lastMessage()?.type, 'registered');
  // 接管是「转移」：槽位行仍是同一条，只是归属换成了新 socket。
  assert.equal(readSlotRows(db).length, 1);

  // 真实顺序：eject 发生在 fetch 里，旧 socket 的 close 事件随后才到 DO。
  hub.webSocketClose(owner as never);
  await settle();
  assert.equal(
    readSlotRows(db).length,
    1,
    '旧 socket 的 close 不能释放已经转移给新会话的槽位（否则 6h TTL 的名额提前消失）'
  );

  const sender = serverOf((await upgrade(hub, 'peerId=AERO-TAKEOV02', '203.0.113.53')).webSocket);
  await sendFrame(hub, sender, {
    type: 'offer',
    targetPeerId: 'AERO-TAKEOV01',
    connectionId: 'to-replacement',
    kind: 'data',
  });
  await settle();
  assert.equal(replacement.lastMessage()?.type, 'offer', '旧 socket 的关闭不能把新会话从 sessionsByPeer 删掉');
  assert.equal(replacement.closed, null);

  // 同 IP 的新连接必须仍然 4029：席位是从旧 socket「转移」过来的，旧 socket 关闭时若再释放
  // 一次，计数就会少 1，这里会错误地放行。
  const next = await upgrade(hub, 'peerId=AERO-TAKEOV03', '203.0.113.52');
  assert.equal(
    serverOf(next.webSocket).lastMessage()?.code,
    'rate-limited',
    '旧 socket 的关闭不能把转移给新会话的席位再释放一次'
  );
});

test('DO 唤醒还原：关闭一条与别人共享 peerId 的旧 socket，不能把在位会话从 sessionsByPeer 删掉', async () => {
  // 唤醒时只有 attachment 可读：两条 socket 都可能带着同一个 peerId（旧 socket 的
  // attachment 在接管时不会被清空），构造期还原是「后写覆盖先写」。
  const stale = new FakeSocket();
  const live = new FakeSocket();
  const { hub, settle } = await createHub({
    restored: [
      { socket: stale, attachment: { clientKey: 'ip:203.0.113.59', peerId: 'AERO-RESTORE1' } },
      { socket: live, attachment: { clientKey: 'ip:203.0.113.59', peerId: 'AERO-RESTORE1' } },
    ],
  });

  const sender = serverOf((await upgrade(hub, 'peerId=AERO-RESTORE2', '203.0.113.60')).webSocket);

  hub.webSocketClose(stale as never);
  await settle();

  await sendFrame(hub, sender, {
    type: 'offer',
    targetPeerId: 'AERO-RESTORE1',
    connectionId: 'wake-1',
    kind: 'data',
  });
  await settle();
  assert.equal(
    live.lastMessage()?.type,
    'offer',
    '旧 socket 的 close 不能按 peerId 无条件删表，否则在位的同 peerId 会话变成幽灵'
  );
  assert.equal(live.closed, null);
});

test('4029 失败不吃名额：同 IP 反复重试仍 4029，关闭一条会话后同 IP 可再注册', async () => {
  const { hub, settle } = await createHub({ maxSessions: '1' });

  const first = serverOf((await upgrade(hub, 'peerId=AERO-QUOTA001', '203.0.113.55')).webSocket);
  assert.equal(first.lastMessage()?.type, 'registered');

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const blocked = await upgrade(hub, `peerId=AERO-QUOTA00${attempt + 2}`, '203.0.113.55');
    const server = serverOf(blocked.webSocket);
    assert.equal(server.lastMessage()?.code, 'rate-limited', `第 ${attempt + 1} 次超限重试都应被拒`);
    assert.equal(closedCode(server), 4029);
  }

  hub.webSocketClose(first as never);
  await settle();

  const afterClose = serverOf((await upgrade(hub, 'peerId=AERO-QUOTA009', '203.0.113.55')).webSocket);
  assert.equal(
    afterClose.lastMessage()?.type,
    'registered',
    '被拒的连接没有吃掉名额，关闭一条会话后同 IP 应能再注册'
  );
});

test('shard 0 的会话槽位：关闭释放自己的槽位，ping 的续期按 30 分钟节流', async () => {
  const { hub, db, settle } = await createHub({ shardCount: '2', maxSessions: '1' });
  const realNow = Date.now;
  let virtualNow = realNow();
  Date.now = () => virtualNow;
  try {
    const socket = serverOf((await upgrade(hub, 'peerId=AERO-SLOT0001', '203.0.113.54')).webSocket);
    assert.equal(socket.lastMessage()?.type, 'registered');

    const slots = readSlotRows(db);
    assert.equal(slots.length, 1, '分片模式注册必须在 shard 0 的全局名额表里占一个槽位');
    assert.equal(slots[0].expires_at, virtualNow + SIGNALING_SESSION_SLOT_TTL_MS);

    // 30 分钟节流窗口内的 ping：pong 正常返回，但槽位不做续期写入。
    const insideWindowMs = 5 * 60 * 1000;
    virtualNow += insideWindowMs;
    await sendFrame(hub, socket, { type: 'ping', ts: 11 });
    await settle();
    assert.equal(socket.lastMessage()?.type, 'pong');
    assert.equal(
      readSlotRows(db)[0].expires_at,
      virtualNow - insideWindowMs + SIGNALING_SESSION_SLOT_TTL_MS,
      '窗口内的 ping 不能写槽位（5s 一次心跳会变成写热点）'
    );

    // 到达 30 分钟后的 ping：续期生效，TTL 从此刻重新计算。
    virtualNow += SIGNALING_SESSION_SLOT_REFRESH_MS - insideWindowMs;
    await sendFrame(hub, socket, { type: 'ping', ts: 12 });
    await settle();
    assert.equal(socket.lastMessage()?.type, 'pong');
    assert.equal(readSlotRows(db)[0].expires_at, virtualNow + SIGNALING_SESSION_SLOT_TTL_MS);

    // 关闭 socket：只删自己的槽位行。
    hub.webSocketClose(socket as never);
    await settle();
    assert.equal(readSlotRows(db).length, 0, '关闭 socket 必须释放它自己的槽位');

    const reopened = serverOf((await upgrade(hub, 'peerId=AERO-SLOT0002', '203.0.113.54')).webSocket);
    assert.equal(reopened.lastMessage()?.type, 'registered', '槽位与席位都回收后同 IP 应能再注册');
  } finally {
    Date.now = realNow;
  }
});

test('ping 的 pong 投递失败：send 抛错被吞掉，不冒泡成未处理 rejection', async () => {
  const { hub, settle } = await createHub({});
  const socket = serverOf((await upgrade(hub, 'peerId=AERO-PONGFAIL', '203.0.113.53')).webSocket);
  assert.equal(socket.lastMessage()?.type, 'registered');

  FakeSocket.failSend = (data) => data.includes('"type":"pong"');
  try {
    // 若 pong 的 send 未捕获，这里会 reject，用例直接变红。
    await sendFrame(hub, socket, { type: 'ping', ts: 21 });
  } finally {
    FakeSocket.failSend = null;
  }
  await settle();
  assert.equal(
    socket.messages().some((message) => message.type === 'pong'),
    false,
    'send 失败时不应记录一条 pong'
  );
});

test('socket 已关闭时的 ping：不发送 pong，也不抛错', async () => {
  const { hub, settle } = await createHub({});
  const socket = serverOf((await upgrade(hub, 'peerId=AERO-PONGCLSD', '203.0.113.52')).webSocket);
  assert.equal(socket.lastMessage()?.type, 'registered');

  const before = socket.messages().length;
  socket.readyState = 3;
  await sendFrame(hub, socket, { type: 'ping', ts: 22 });
  await settle();
  assert.equal(socket.messages().length, before, '关闭的 socket 不应再收到 pong');
});

test('跨片投递：本片直投不走 RPC；目标片 5xx / 未命中回 peer-unavailable 并记指标', async () => {
  let nextRpc: RpcResult = { status: 500, body: { delivered: false } };
  const { hub, settle, rpcCalls, metrics } = await createHub({
    shardCount: '2',
    signalingHub: { respond: () => nextRpc },
  });

  const senderPeerId = peerIdOnShard(0, 'AERO-XSHARD-A');
  const localPeerId = peerIdOnShard(0, 'AERO-XSHARD-B');
  const remotePeerId = peerIdOnShard(1, 'AERO-XSHARD-C');

  const sender = serverOf((await upgrade(hub, `peerId=${senderPeerId}`, '203.0.113.56')).webSocket);
  const localTarget = serverOf((await upgrade(hub, `peerId=${localPeerId}`, '203.0.113.56')).webSocket);
  assert.equal(localTarget.lastMessage()?.type, 'registered');

  const senderErrors = () => sender.messages().filter((frame) => frame.type === 'error');
  const crossShardFailures = () => metrics().filter((metric) => metric.event === 'signal_cross_shard_failed');

  // 1) 本片有该会话：直接投递，绝不发 RPC。
  await sendFrame(hub, sender, {
    type: 'offer',
    targetPeerId: localPeerId,
    connectionId: 'local-1',
    kind: 'data',
  });
  await settle();
  assert.equal(localTarget.lastMessage()?.type, 'offer');
  assert.equal(rpcCalls.length, 0, '本片直投不能走跨片 RPC');

  // 2) 目标片 RPC 5xx：仍回 peer-unavailable，并按 rpc_status 记失败指标。
  nextRpc = { status: 503, body: { delivered: false } };
  const errorsBefore = senderErrors().length;
  await sendFrame(hub, sender, {
    type: 'offer',
    targetPeerId: remotePeerId,
    connectionId: 'cross-1',
    kind: 'data',
  });
  await settle();
  assert.equal(senderErrors().length, errorsBefore + 1, '跨片失败必须让调用方收到 peer-unavailable');
  assert.equal(sender.lastMessage()?.code, 'peer-unavailable');
  assert.equal(crossShardFailures().length, 1);
  assert.equal(crossShardFailures()[0].reason, 'rpc_status');
  assert.equal(crossShardFailures()[0].status, 503);
  assert.equal(rpcCalls[0].shardName, 'signaling-shard-1', '路由必须按 peerId 的 rendezvous 结果选片');
  assert.match(rpcCalls[0].url, /\/internal\/deliver-signaling$/);

  // 3) RPC 成功但目标不在那片（delivered:false）：按 unknown_target 记账，同样回 peer-unavailable。
  nextRpc = { status: 200, body: { delivered: false } };
  await sendFrame(hub, sender, {
    type: 'offer',
    targetPeerId: remotePeerId,
    connectionId: 'cross-2',
    kind: 'data',
  });
  await settle();
  assert.equal(crossShardFailures().length, 2);
  assert.equal(crossShardFailures()[1].reason, 'unknown_target');
  assert.equal(sender.lastMessage()?.code, 'peer-unavailable');

  // 4) 投递成功：不再回 peer-unavailable，并记 delivered 指标。
  nextRpc = { status: 200, body: { delivered: true } };
  const deliveredBefore = senderErrors().length;
  await sendFrame(hub, sender, {
    type: 'offer',
    targetPeerId: remotePeerId,
    connectionId: 'cross-3',
    kind: 'data',
  });
  await settle();
  assert.equal(senderErrors().length, deliveredBefore, '成功投递不该再发 peer-unavailable');
  assert.equal(metrics().filter((metric) => metric.event === 'signal_cross_shard_delivered').length, 1);
  assert.equal(rpcCalls.length, 3);
  const forwarded = rpcCalls[2].body as { targetPeerId: string; message: string };
  assert.equal(forwarded.targetPeerId, remotePeerId);
  assert.deepEqual(JSON.parse(forwarded.message), {
    type: 'offer',
    targetPeerId: remotePeerId,
    connectionId: 'cross-3',
    kind: 'data',
    sourcePeerId: senderPeerId,
  });
});

test('跨片接收端：/internal/deliver-signaling 只投本片会话，未知目标回 delivered:false', async () => {
  const { hub, settle } = await createHub();

  const target = serverOf((await upgrade(hub, 'peerId=AERO-DELIVIN01', '203.0.113.58')).webSocket);
  const deliver = (targetPeerId: string, message: string) =>
    hub.fetch(
      new Request('https://signaling.internal/internal/deliver-signaling', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetPeerId, message }),
      })
    ) as unknown as Promise<FakeResponse>;

  const delivered = await deliver('AERO-DELIVIN01', JSON.stringify({ type: 'ice-candidate', candidate: 'x' }));
  await settle();
  assert.equal(delivered.status, 200);
  assert.deepEqual(await delivered.json(), { delivered: true });
  assert.equal(target.lastMessage()?.type, 'ice-candidate', '跨片收到的帧必须原样投给本片 socket');

  const missing = await deliver('AERO-DELIVIN02', JSON.stringify({ type: 'offer' }));
  assert.equal(missing.status, 200);
  assert.deepEqual(await missing.json(), { delivered: false }, '目标不在本片时不能假装投递成功');
});

test('webSocketMessage：同一 socket 超过固定窗口上限回 rate-limited 并关 1008', async () => {
  const { hub } = await createHub();
  const socket = serverOf((await upgrade(hub, 'peerId=AERO-BURST001', '203.0.113.57')).webSocket);
  const baseline = socket.sent.length;

  for (let index = 0; index < MAX_SIGNALING_MESSAGES_PER_WINDOW; index += 1) {
    await sendFrame(hub, socket, { type: 'pong' });
  }
  assert.equal(socket.sent.length, baseline, '窗口配额内的帧不应被拒');

  await sendFrame(hub, socket, { type: 'pong' });
  const error = socket.lastMessage();
  assert.equal(error?.type, 'error');
  assert.equal(error?.code, 'rate-limited');
  assert.equal(closedCode(socket), 1008, '超限必须是终态 1008，客户端才会停止重试');
});

test('替身语义：未 acceptWebSocket 的 socket 不能 send，101 响应必须带 webSocket', () => {
  const bare = new FakeSocket();
  assert.throws(() => bare.send('{}'), /before acceptWebSocket/);

  bare.markAccepted();
  bare.send('{}');
  assert.deepEqual(bare.lastMessage(), {});

  assert.throws(() => new FakeResponse(null, { status: 101 }), /missing webSocket/);
  assert.throws(() => new FakeResponse('nope', { status: 101, webSocket: bare }), /must not carry a body/);

  const accepted = new FakeResponse(null, { status: 101, webSocket: bare });
  assert.equal(accepted.webSocket, bare);
  assert.equal(accepted.ok, false, '101 不是 2xx，ok 必须为 false');
});

test('注册途中 socket 关闭：不写会话、名额与槽位一起回滚', async () => {
  // 复现金评审 C：名额 reserve 是跨 DO RPC，socket 可能在 await 期间关闭。旧实现会把
  // 会话写进三张 map、把槽位挂在一个已死的 socket 上——回收只发生在 close 事件里，
  // 而那时 clientBySocket 还没写，等于永久泄漏名额。
  const holder: { current: Awaited<ReturnType<typeof createHub>> | null } = { current: null };
  let closedOnce = false;
  const created = await createHub({
    shardCount: '2',
    shardName: 'signaling-shard-1',
    shareCodeLookup: 'stub',
    signalingHub: {
      respond: (call) => {
        const body = call.body as { action?: string; lookups?: unknown[] } | null;
        if (call.url.endsWith('/internal/lookup-share-codes')) {
          const count = Array.isArray(body?.lookups) ? body.lookups.length : 0;
          return { status: 200, body: { records: Array.from({ length: count }, () => null) } };
        }
        if (body?.action === 'reserve') {
          // 模拟 RPC 往返期间客户端断开：close 事件先到，注册流程随后才继续。
          if (!closedOnce) {
            closedOnce = true;
            holder.current?.sockets.at(-1)?.close(1006, 'gone');
          }
          return { status: 200, body: { granted: true } };
        }
        if (call.url.endsWith('/internal/session-slot')) {
          return { status: 200, body: { granted: true, released: true } };
        }
        if (call.url.endsWith('/internal/session-binding')) {
          return { status: 200, body: { allowed: true } };
        }
        return { status: 200, body: {} };
      },
    },
  });
  holder.current = created;

  const response = await upgrade(created.hub, 'peerId=AERO-CLOSED001', '203.0.113.60');
  const server = serverOf(response.webSocket);
  assert.equal(server.sent.length, 0, 'socket 已关闭就不该再写 registered');
  assert.equal(closedCode(server), 1006, '关闭来自客户端，服务端不应再补一次 close');

  await created.settle();
  assert.equal(readSlotRows(created.db).length, 0, '失败注册必须释放槽位，不能永久占名额');

  // 名额没有被吃掉：同一个 IP 还能正常注册。
  const fresh = serverOf((await upgrade(created.hub, 'peerId=AERO-CLOSED002', '203.0.113.60')).webSocket);
  assert.equal(fresh.lastMessage()?.type, 'registered');
});

test('跨 IP 接管时旧 socket 先断开：配额只释放一次，同 IP 的活会话不会被漏算', async () => {
  // 复现安全评审：ejectExisting 与判定之间隔着一次跨 DO 名额 RPC。旧 socket 可能在 await
  // 期间自己 close（unregisterSocket 已按它所属的出口 IP release 过一次），旧实现随后又
  // 无条件 release 一次，把该 IP 上另一条活会话的计数也减掉——每 IP 上限被悄悄放宽。
  // 只有跨 IP 接管会走到「释放旧 IP」这一步，所以这里用两个出口 IP。
  const ipOld = '203.0.113.71';
  const ipNew = '203.0.113.72';
  const holder: { current: Awaited<ReturnType<typeof createHub>> | null } = { current: null };
  let pauseNextReserve = false;
  let resumeReserve: (() => void) | null = null;

  const created = await createHub({
    maxSessions: '2',
    shardCount: '2',
    shardName: 'signaling-shard-1',
    shareCodeLookup: 'stub',
    signalingHub: {
      respond: async (call) => {
        const body = call.body as { action?: string; slotId?: string; clientKey?: string; releaseToken?: string; lookups?: unknown[] } | null;
        const sql = () => createSqlite(holder.current!.db);
        if (call.url.endsWith('/internal/lookup-share-codes')) {
          const count = Array.isArray(body?.lookups) ? body.lookups.length : 0;
          return { status: 200, body: { records: Array.from({ length: count }, () => null) } };
        }
        if (call.url.endsWith('/internal/session-binding')) {
          return { status: 200, body: { allowed: true } };
        }
        if (body?.action === 'reserve') {
          if (pauseNextReserve) {
            pauseNextReserve = false;
            await new Promise<void>((resolve) => {
              resumeReserve = resolve;
            });
          }
          // 这一段专门验证 Do 内存里的每出口 IP 席位计数：全局槽位表一律放行，
          // 否则公共层的上限会把 limiter 的漂移掩盖掉。
          return { status: 200, body: { granted: true } };
        }
        if (body?.action === 'replace') {
          // 接管提交：registered 投递成功之后才删被顶替的旧行（reserve 只让出计数）。
          applySessionSlotReplaceCommit(sql(), {
            slotId: body.slotId ?? '',
            releaseToken: typeof body.releaseToken === 'string' ? body.releaseToken : '',
          });
          return { status: 200, body: { replaced: true } };
        }
        if (body?.action === 'release') {
          applySessionSlotRelease(
            sql(),
            body.slotId ?? '',
            typeof body.releaseToken === 'string' ? body.releaseToken : undefined
          );
          return { status: 200, body: { released: true } };
        }
        return { status: 200, body: {} };
      },
    },
  });
  holder.current = created;

  // 旧 IP 上两条活会话（占满该 IP 上限），新 IP 上一条，用于跨 IP 接管。
  const peerTarget = 'AERO-EJECTX001';
  const socketTarget = serverOf((await upgrade(created.hub, `peerId=${peerTarget}`, ipOld)).webSocket);
  serverOf((await upgrade(created.hub, 'peerId=AERO-EJECTX002', ipOld)).webSocket);
  const mover = serverOf((await upgrade(created.hub, 'peerId=AERO-EJECTX003', ipNew)).webSocket);
  assert.equal(socketTarget.lastMessage()?.type, 'registered');
  assert.equal(mover.lastMessage()?.type, 'registered');

  // 从新 IP 接管 target：名额 RPC 挂住，期间旧 socket 断开（它已先释放旧 IP 的一个计数）。
  pauseNextReserve = true;
  const takeover = upgrade(created.hub, `peerId=${peerTarget}`, ipNew);
  for (let waited = 0; resumeReserve === null; waited += 1) {
    if (waited > 400) throw new Error('reserve RPC 没有被挂住，用例前提不成立');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  created.hub.webSocketClose(socketTarget as never);
  await created.settle();
  (resumeReserve as unknown as () => void)();

  const accepted = await takeover;
  assert.equal(accepted.status, 101);
  assert.equal(serverOf(accepted.webSocket).lastMessage()?.type, 'registered', '接管应当成功');
  await created.settle();

  // 旧 IP 上仍有一条活会话，所以还能再进 1 个；第 2 个必须被拒。
  const another = serverOf((await upgrade(created.hub, 'peerId=AERO-EJECTX004', ipOld)).webSocket);
  assert.equal(
    another.lastMessage()?.type,
    'registered',
    '旧 socket 断开只该释放一次，旧 IP 应还剩 1 个空位'
  );
  const overflow = await upgrade(created.hub, 'peerId=AERO-EJECTX005', ipOld);
  assert.equal(
    serverOf(overflow.webSocket).lastMessage()?.code,
    'rate-limited',
    '若旧 IP 被多减一次，这里会错误地放行第 3 条活会话'
  );
});

test('分片模式下 commit 返回 superseded 时记指标，而不是当作成功静默吞掉', async () => {
  // 复现金评审 E：分片 commit 以前只看 response.ok，2xx 就算成功，superseded 既没有
  // 指标也没有补偿，迟到写入的语义在分片路径上完全丢失。
  const { hub, metrics, settle } = await createHub({
    shardCount: '2',
    shardName: 'signaling-shard-1',
    signalingHub: {
      respond: (call) => {
        const body = call.body as { action?: string } | null;
        if (body?.action === 'commit') {
          return { status: 200, body: { committed: false, superseded: true } };
        }
        if (call.url.endsWith('/internal/session-slot')) {
          return { status: 200, body: { granted: true } };
        }
        return {
          status: 200,
          body: {
            allowed: true,
            proof: 'f'.repeat(64),
            pending: {
              proofHash: 'e'.repeat(64),
              boundSecretHash: 'a'.repeat(64),
              expectedProofHash: null,
            },
          },
        };
      },
    },
  });

  const server = serverOf(
    (await upgrade(hub, `peerId=AERO-SUPERSED1&sessionSecretHash=${hash('a')}`, '203.0.113.61')).webSocket
  );
  await settle();
  assert.equal(server.lastMessage()?.type, 'registered');
  const superseded = metrics().filter((line) => line.event === 'signal_session_binding_commit_superseded');
  assert.equal(superseded.length, 1, 'superseded 必须留下可观测痕迹');
  assert.equal(superseded[0]?.path, 'shard-rpc');
});

test('交错注册竞态：A 的名额 RPC 在途时 B 落定，A 回 session-conflict 且不覆盖 B 的会话与槽位', async () => {
  // 复现安全评审 F：判定（sessionsByPeer 为空）与落定之间隔着一次跨 DO RPC。两个连接都
  // 认为自己是首个连接；先落定的 B 已经收到 registered，A 恢复后若不复核就会把它从 map
  // 里顶掉（幽灵连接），还把自己的槽位永久挂在一条死会话上。
  const peerId = 'AERO-RACE0001';
  const ipA = '203.0.113.81';
  const ipB = '203.0.113.82';
  const handle: { current: Awaited<ReturnType<typeof createHub>> | null } = { current: null };
  let upgradeB: Promise<FakeResponse> | null = null;

  const created = await createHub({
    shardCount: '2',
    shardName: 'signaling-shard-1',
    shareCodeLookup: 'stub',
    signalingHub: {
      respond: async (call) => {
        const body = call.body as
          | { action?: string; slotId?: string; clientKey?: string; releaseToken?: string; lookups?: unknown[] }
          | null;
        const sql = () => createSqlite(handle.current!.db);
        // 本片是 shard 1：名额 reserve 是跨 DO RPC，A 正好在这里让出事件循环。
        if (body?.action === 'reserve') {
          if (!upgradeB) {
            // B 与 A 同 peerId、不同出口 IP：等它完整注册并落定之后，才让 A 的 RPC 返回。
            upgradeB = upgrade(handle.current!.hub, `peerId=${peerId}`, ipB);
            await upgradeB;
          }
          const granted = applySessionSlotReserve(sql(), {
            slotId: body.slotId ?? '',
            clientKey: body.clientKey ?? '',
            releaseToken: typeof body.releaseToken === 'string' ? body.releaseToken : '',
            now: Date.now(),
            maxSessions: 12,
            ttlMs: SIGNALING_SESSION_SLOT_TTL_MS,
          });
          return { status: 200, body: { granted } };
        }
        if (body?.action === 'replace') {
          // 接管提交：registered 投递成功之后才删被顶替的旧行（reserve 只让出计数）。
          applySessionSlotReplaceCommit(sql(), {
            slotId: body.slotId ?? '',
            releaseToken: typeof body.releaseToken === 'string' ? body.releaseToken : '',
          });
          return { status: 200, body: { replaced: true } };
        }
        if (body?.action === 'release') {
          applySessionSlotRelease(
            sql(),
            body.slotId ?? '',
            typeof body.releaseToken === 'string' ? body.releaseToken : undefined
          );
          return { status: 200, body: { released: true } };
        }
        if (call.url.endsWith('/internal/lookup-share-codes')) {
          const count = Array.isArray(body?.lookups) ? body.lookups.length : 0;
          return { status: 200, body: { records: Array.from({ length: count }, () => null) } };
        }
        // 绑定判定：两者都是首次注册，允许。
        return { status: 200, body: { allowed: true } };
      },
    },
  });
  handle.current = created;

  const socketA = serverOf((await upgrade(created.hub, `peerId=${peerId}`, ipA)).webSocket);
  const responseB = await upgradeB!;
  const socketB = serverOf(responseB.webSocket);
  await created.settle();

  // A 输了竞争：复核 map 之后按冲突拒绝，绝不写自己的会话、也不驱逐 B。
  assert.equal(socketA.lastMessage()?.code, 'session-conflict', 'A 在 await 之后必须重读 sessionsByPeer');
  assert.equal(closedCode(socketA), 4010, '输掉竞争是终态，客户端必须拿到 4010');
  assert.equal(
    socketA.messages().some((frame) => frame.type === 'registered'),
    false,
    'A 不能先拿到 registered 再被拒，否则它就是没有归属的幽灵连接'
  );
  assert.equal(
    created.metrics().filter((metric) => metric.event === 'signal_session_conflict').length,
    1,
    '冲突必须留下可观测指标'
  );

  // B 的会话与槽位都不该被 A 的迟到注册影响。
  assert.equal(socketB.lastMessage()?.type, 'registered');
  assert.equal(socketB.closed, null, 'B 不能被 A 的迟到注册关闭');
  const slots = readSlotRows(created.db);
  assert.equal(slots.length, 1, 'A 输掉竞争必须回滚自己领到的槽位，最终只剩 B 的一条');
  assert.equal(slots[0].client_key, `ip:${ipB}`, '留下的槽位必须归属 B');

  // B 仍在 sessionsByPeer：新连接投到这个 peerId 必须落到 B。
  const sender = serverOf((await upgrade(created.hub, 'peerId=AERO-RACE0002', '203.0.113.83')).webSocket);
  await sendFrame(created.hub, sender, {
    type: 'offer',
    targetPeerId: peerId,
    connectionId: 'race-1',
    kind: 'data',
  });
  await created.settle();
  assert.equal(socketB.lastMessage()?.type, 'offer', 'B 必须仍是该 peerId 的在位会话');
  assert.equal(socketB.closed, null);
});

test('并发接管同一会话：事后只剩一条名额，且它归属已注册的那条连接', async () => {
  // 复现安全评审 M1：两条连接同时接管同一个 peerId 时会复用同一个 slotId，后 reserve 的
  // 一方把 release_token 改写成自己，落败方回滚就按 token 删掉了胜出方（已收到
  // registered）的名额——该会话之后 renew 永远失败，全局 12 会话上限退化成「每片各 12 条」。
  const peerId = 'AERO-TAKEOVERDUP';
  const ipOwner = '203.0.113.70';
  const ipA = '203.0.113.71';
  const ipB = '203.0.113.72';
  const handle: { current: Awaited<ReturnType<typeof createHub>> | null } = { current: null };
  let upgradeB: Promise<FakeResponse> | null = null;
  // 第 1 次是旧会话自己注册，第 2 次才是第一个接管方：此刻让第二个接管方完整落定。
  let reserveCalls = 0;
  const reserveBodies: { slotId: string; releaseToken: string }[] = [];

  const created = await createHub({
    shardCount: '2',
    shardName: 'signaling-shard-1',
    shareCodeLookup: 'stub',
    signalingHub: {
      respond: async (call) => {
        const body = call.body as
          | {
              action?: string;
              slotId?: string;
              clientKey?: string;
              releaseToken?: string;
              replaces?: { slotId?: string; releaseToken?: string };
              lookups?: unknown[];
            }
          | null;
        const sql = () => createSqlite(handle.current!.db);
        if (body?.action === 'reserve') {
          reserveBodies.push({
            slotId: body.slotId ?? '',
            releaseToken: body.releaseToken ?? '',
          });
          // 第一个接管方让出事件循环：等第二个接管方完整落定之后再返回自己的 reserve 结果。
          reserveCalls += 1;
          if (reserveCalls === 2) {
            upgradeB = upgrade(handle.current!.hub, `peerId=${peerId}`, ipB);
            await upgradeB;
          }
          const granted = applySessionSlotReserve(sql(), {
            slotId: body.slotId ?? '',
            clientKey: body.clientKey ?? '',
            releaseToken: typeof body.releaseToken === 'string' ? body.releaseToken : '',
            ...(body.replaces?.slotId && body.replaces?.releaseToken
              ? {
                  replaces: {
                    slotId: body.replaces.slotId,
                    releaseToken: body.replaces.releaseToken,
                  },
                }
              : {}),
            now: Date.now(),
            maxSessions: 12,
            ttlMs: SIGNALING_SESSION_SLOT_TTL_MS,
          });
          return { status: 200, body: { granted } };
        }
        if (body?.action === 'replace') {
          // 接管提交：registered 投递成功之后才删被顶替的旧行（reserve 只让出计数）。
          applySessionSlotReplaceCommit(sql(), {
            slotId: body.slotId ?? '',
            releaseToken: typeof body.releaseToken === 'string' ? body.releaseToken : '',
          });
          return { status: 200, body: { replaced: true } };
        }
        if (body?.action === 'release') {
          applySessionSlotRelease(
            sql(),
            body.slotId ?? '',
            typeof body.releaseToken === 'string' ? body.releaseToken : undefined
          );
          return { status: 200, body: { released: true } };
        }
        if (call.url.endsWith('/internal/lookup-share-codes')) {
          const count = Array.isArray(body?.lookups) ? body.lookups.length : 0;
          return { status: 200, body: { records: Array.from({ length: count }, () => null) } };
        }
        return { status: 200, body: { allowed: true } };
      },
    },
  });
  handle.current = created;

  const owner = serverOf((await upgrade(created.hub, `peerId=${peerId}`, ipOwner)).webSocket);
  await created.settle();
  assert.equal(owner.lastMessage()?.type, 'registered');
  assert.equal(readSlotRows(created.db).length, 1, '第一条会话必须占一个名额');

  const socketA = serverOf((await upgrade(created.hub, `peerId=${peerId}`, ipA)).webSocket);
  const responseB = await upgradeB!;
  assert.equal(responseB.status, 101, `B 的升级必须成功，实际 ${responseB.status}`);
  const socketB = serverOf(responseB.webSocket);
  await created.settle();

  // 谁赢由时序决定：只要求「恰好一条注册成功」。
  const registered = [socketA, socketB].filter(
    (socket) => socket.lastMessage()?.type === 'registered'
  );
  assert.equal(registered.length, 1, '同一 peerId 只能有一个注册成功的会话');
  const survivor = registered[0]!;
  const loser = survivor === socketA ? socketB : socketA;
  assert.equal(loser.closed?.code, 4010);

  const slots = readSlotRows(created.db);
  assert.equal(slots.length, 1, '并发接管后只能剩一条活名额（落败方回滚不能删掉胜出方的）');
  const survivorAttachment = survivor.deserializeAttachment() as { slotReleaseToken?: string };
  assert.equal(
    slots[0]!.release_token,
    survivorAttachment.slotReleaseToken,
    '留下的名额必须归属已注册的那条连接'
  );
  assert.equal(
    applySessionSlotRenew(createSqlite(created.db), {
      slotId: slots[0]!.slot_id,
      now: Date.now(),
      ttlMs: SIGNALING_SESSION_SLOT_TTL_MS,
    }),
    true,
    '胜出方的名额必须还能续期，否则全局计数会退化成每片各算一次'
  );

  // 归属凭证必须是一条连接一个：如果 worker 这里写成常量（或复用别的连接的值），
  // 「按 token 条件删除」就退化成「按 slotId 盲删」，并发接管时落败方又会删掉胜出方。
  assert.equal(reserveBodies.length, 3, '旧会话 + 两个接管方各 reserve 一次');
  assert.equal(
    new Set(reserveBodies.map((reserve) => reserve.releaseToken)).size,
    reserveBodies.length,
    '每条连接都必须自铸唯一的 releaseToken'
  );
  assert.equal(
    new Set(reserveBodies.map((reserve) => reserve.slotId)).size,
    reserveBodies.length,
    '每条连接都必须新铸 slotId，不得复用旧会话的那一个'
  );
  const ownerAttachment = owner.deserializeAttachment() as { slotReleaseToken?: string };
  assert.ok(ownerAttachment.slotReleaseToken !== undefined);
  assert.ok(
    reserveBodies
      .slice(1)
      .every((reserve) => reserve.releaseToken !== ownerAttachment.slotReleaseToken),
    '接管方的 token 不能等于被顶替会话的 token'
  );
});

test('跨片投递 RPC 抛错：调用方收到 peer-unavailable，只记一条 rpc_error 失败指标', async () => {
  // 「目标片 5xx」与「目标片不可达（fetch reject）」是两条分支：后者只有 catch 里的
  // rpc_error。若被吞成成功或漏记指标，排障时会把「分片挂了」显示成「对方不在线」。
  const { hub, settle, rpcCalls, metrics } = await createHub({
    shardCount: '2',
    signalingHub: {
      respond: () => {
        throw new Error('signaling shard unreachable');
      },
    },
  });

  const sender = serverOf(
    (await upgrade(hub, `peerId=${peerIdOnShard(0, 'AERO-RPCERR-A')}`, '203.0.113.84')).webSocket
  );
  const remotePeerId = peerIdOnShard(1, 'AERO-RPCERR-B');

  await sendFrame(hub, sender, {
    type: 'offer',
    targetPeerId: remotePeerId,
    connectionId: 'rpc-error',
    kind: 'data',
  });
  await settle();

  assert.equal(sender.lastMessage()?.code, 'peer-unavailable', 'RPC 抛错也必须让调用方拿到终态');
  assert.equal(rpcCalls.length, 1, '失败前必须真的发起过一次跨片 RPC');
  const failures = metrics().filter((metric) => metric.event === 'signal_cross_shard_failed');
  assert.equal(failures.length, 1, '异常分支必须且只能记一条失败指标');
  assert.equal(failures[0].reason, 'rpc_error');
  assert.equal(failures[0].targetShard, 1);
});

test('webSocketError：单独的错误路径也回收会话与席位，且不误删同 peerId 的其他 socket', async () => {
  // webSocketError 与 webSocketClose 共用回收函数，但它是独立注册的回调：漏接就会让
  // 「异常断开的连接」永久占着 peerId 与名额（close 事件不一定跟着来）。
  const stale = new FakeSocket();
  const live = new FakeSocket();
  const { hub, settle } = await createHub({
    maxSessions: '1',
    restored: [
      { socket: stale, attachment: { clientKey: 'ip:203.0.113.91', peerId: 'AERO-ERRPATH1' } },
      { socket: live, attachment: { clientKey: 'ip:203.0.113.91', peerId: 'AERO-ERRPATH1' } },
    ],
  });
  const failing = serverOf((await upgrade(hub, 'peerId=AERO-ERRPATH2', '203.0.113.92')).webSocket);
  assert.equal(failing.lastMessage()?.type, 'registered');

  // 1) 非归属 socket 的错误：不能按 peerId 无条件删表。
  hub.webSocketError(stale as never);
  await settle();
  const sender = serverOf((await upgrade(hub, 'peerId=AERO-ERRPATH3', '203.0.113.93')).webSocket);
  await sendFrame(hub, sender, {
    type: 'offer',
    targetPeerId: 'AERO-ERRPATH1',
    connectionId: 'err-1',
    kind: 'data',
  });
  await settle();
  assert.equal(live.lastMessage()?.type, 'offer', '错误路径不能把同 peerId 的在位会话从 map 删掉');
  assert.equal(live.closed, null);

  // 2) 归属 socket 的错误：会话与席位一起回收，同 IP 立刻能再注册一条。
  hub.webSocketError(failing as never);
  await settle();
  await sendFrame(hub, sender, {
    type: 'offer',
    targetPeerId: 'AERO-ERRPATH2',
    connectionId: 'err-2',
    kind: 'data',
  });
  await settle();
  assert.equal(sender.lastMessage()?.code, 'peer-unavailable', '错误路径必须把该 socket 从会话表移除');

  const reopened = await upgrade(hub, 'peerId=AERO-ERRPATH4', '203.0.113.92');
  assert.equal(
    serverOf(reopened.webSocket).lastMessage()?.type,
    'registered',
    'webSocketError 必须释放席位，否则同 IP 会被自己的死连接 4029'
  );
});

test('同 IP 接管时旧 socket 在名额 RPC 期间断开：席位要补领，上限不会被放宽', async () => {
  // 复现安全评审：席位「转移」判定用的是 reserve 之前的 existingClientKey。旧 socket
  // 若在 RPC 期间 close（unregisterSocket 已 release 一次），transfer 分支既不 acquire
  // 也不 release —— 新连接上线却不计数，每出口 IP 的上限被悄悄放宽。
  const ip = '203.0.113.81';
  const holder: { current: Awaited<ReturnType<typeof createHub>> | null } = { current: null };
  let pauseNextReserve = false;
  let resumeReserve: (() => void) | null = null;

  const created = await createHub({
    maxSessions: '1',
    shardCount: '2',
    shardName: 'signaling-shard-1',
    shareCodeLookup: 'stub',
    signalingHub: {
      respond: async (call) => {
        const body = call.body as { action?: string; lookups?: unknown[] } | null;
        if (call.url.endsWith('/internal/lookup-share-codes')) {
          const count = Array.isArray(body?.lookups) ? body.lookups.length : 0;
          return { status: 200, body: { records: Array.from({ length: count }, () => null) } };
        }
        if (call.url.endsWith('/internal/session-binding')) {
          return { status: 200, body: { allowed: true } };
        }
        if (body?.action === 'reserve') {
          if (pauseNextReserve) {
            pauseNextReserve = false;
            await new Promise<void>((resolve) => {
              resumeReserve = resolve;
            });
          }
          // 全局槽位一律放行：这一条只验证 Do 内存里的每出口 IP 席位计数。
          return { status: 200, body: { granted: true } };
        }
        return { status: 200, body: { released: true } };
      },
    },
  });
  holder.current = created;

  const peer = 'AERO-SEATDRIFT1';
  const target = serverOf((await upgrade(created.hub, `peerId=${peer}`, ip)).webSocket);
  assert.equal(target.lastMessage()?.type, 'registered');

  pauseNextReserve = true;
  const takeover = upgrade(created.hub, `peerId=${peer}`, ip);
  for (let waited = 0; resumeReserve === null; waited += 1) {
    if (waited > 400) throw new Error('reserve RPC 没有被挂住，用例前提不成立');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  // 旧 socket 在 RPC 期间断开：它自己的 close 已经把唯一席位还回去了。
  created.hub.webSocketClose(target as never);
  await created.settle();
  (resumeReserve as unknown as () => void)();

  const accepted = await takeover;
  assert.equal(
    serverOf(accepted.webSocket).lastMessage()?.type,
    'registered',
    '旧 socket 断开不该让接管失败'
  );
  await created.settle();

  // 新连接现在必须占着那个唯一席位：同 IP 再来一条必须被拒。
  const overflow = await upgrade(created.hub, 'peerId=AERO-SEATDRIFT2', ip);
  assert.equal(
    serverOf(overflow.webSocket).lastMessage()?.code,
    'rate-limited',
    '若 transfer 落空后没有补领席位，这条会被错误放行'
  );
});

test('同 IP 接管投递 registered 失败：席位随回滚释放，不会永久吃掉一个名额', async () => {
  // 复现安全评审：transfer 分支下旧 socket 已从 clientBySocket 摘除，回滚时若不认得
  // 「席位已经转给新连接」，release 就不会发生 —— 反复失败的接管能把该 IP 的名额耗光。
  const ip = '203.0.113.91';
  const { hub, settle } = await createHub({ maxSessions: '1' });
  const peer = 'AERO-SENDFAIL1';
  const target = serverOf((await upgrade(hub, `peerId=${peer}`, ip)).webSocket);
  assert.equal(target.lastMessage()?.type, 'registered');

  FakeSocket.failSend = (data) => data.includes('"type":"registered"');
  try {
    const takeover = await upgrade(hub, `peerId=${peer}`, ip);
    const next = serverOf(takeover.webSocket);
    assert.equal(
      next.messages().some((message) => message.type === 'registered'),
      false,
      '帧没发出去就不能算注册成功'
    );
  } finally {
    FakeSocket.failSend = null;
  }
  await settle();

  const fresh = serverOf((await upgrade(hub, 'peerId=AERO-SENDFAIL2', ip)).webSocket);
  assert.equal(
    fresh.lastMessage()?.type,
    'registered',
    '回滚必须释放 transfer 来的席位，否则该 IP 的名额被永久吃掉'
  );
});

// ---- 凭证传输：Sec-WebSocket-Protocol ----
//
// 背景（安全复评 P3）：`code`/`token`/`sessionSecretHash`/`sessionProof` 放进 WSS 的 query
// 会随请求行进接入日志与边缘日志；日志里的 proof 被抢用会把原持有者锁成 4010（绑定 24h）。
// 服务端必须同时支持两条路径：协议头优先、query 回落（旧客户端与既有测试都靠回落）。

test('凭证只走 Sec-WebSocket-Protocol：query 不带摘要也能完成绑定并回显非秘密协议', async () => {
  const { hub } = await createHub();
  const secretHash = hash('c');
  const { protocol, baseProtocol } = encodeWsCredentials({ sessionSecretHash: secretHash });

  const accepted = await upgrade(hub, 'peerId=AERO-WSPROTO01', '198.51.100.231', {
    'Sec-WebSocket-Protocol': `${baseProtocol}, ${protocol}`,
  });
  assert.equal(accepted.status, 101);
  assert.equal(
    accepted.headers.get('Sec-WebSocket-Protocol'),
    baseProtocol,
    '只回显 aerodrop.v1；回显凭证协议等于把它再写进响应头'
  );

  const server = serverOf(accepted.webSocket);
  const registered = server.lastMessage() as { type: string; sessionProof?: string };
  assert.equal(registered.type, 'registered');
  assert.match(registered.sessionProof ?? '', /^[0-9a-f]{64}$/, '协议头里的摘要必须真的被采纳');

  // 采纳的证据：同 peerId 不带任何凭证的连接会被判冲突（否则说明摘要没进绑定表）。
  const attacker = serverOf((await upgrade(hub, 'peerId=AERO-WSPROTO01', '198.51.100.232')).webSocket);
  assert.equal(attacker.lastMessage()?.code, 'session-conflict');
  assert.equal(closedCode(attacker), 4010);
});

test('协议头坏掉时回落到 query：坏凭证不能把旧客户端打死', async () => {
  const { hub } = await createHub();
  const secretHash = hash('d');

  const accepted = await upgrade(
    hub,
    `peerId=AERO-WSPROTO02&sessionSecretHash=${secretHash}`,
    '198.51.100.233',
    { 'Sec-WebSocket-Protocol': `${WS_BASE_PROTOCOL}, ${WS_CREDENTIAL_PROTOCOL_PREFIX}!!!not-base64!!!` }
  );
  assert.equal(accepted.status, 101);
  const server = serverOf(accepted.webSocket);
  const registered = server.lastMessage() as { type: string; sessionProof?: string };
  assert.equal(registered.type, 'registered');
  assert.match(registered.sessionProof ?? '', /^[0-9a-f]{64}$/);

  // 回落用的确实是 query 里的摘要：不带凭证的连接仍旧被判冲突。
  const attacker = serverOf((await upgrade(hub, 'peerId=AERO-WSPROTO02', '198.51.100.234')).webSocket);
  assert.equal(attacker.lastMessage()?.code, 'session-conflict');
  assert.equal(closedCode(attacker), 4010);
});

test('shard 0 名额表不可达：升级回 503 + Retry-After，而不是放行超限注册', async () => {
  // 旧实现把「名额服务故障」和「名额已满」混成同一个 true：shard 0 抖动期间注册会带着
  // 一个从未落库的 slotId 跑完，全局 12 会话上限被整台出口 IP 绕过。现在故障是可重试的
  // 503——客户端已有退避重连逻辑，代价只是一次可重试的失败。
  const created = await createHub({
    shardCount: '2',
    shardName: 'signaling-shard-1',
    maxSessions: '1',
    signalingHub: {
      respond: (call) => {
        const body = call.body as { action?: string } | null;
        if (call.url.endsWith('/internal/session-binding')) {
          return { status: 200, body: { allowed: true } };
        }
        if (call.url.endsWith('/internal/session-slot') && body?.action === 'reserve') {
          return { status: 500, body: { error: 'boom' } };
        }
        return { status: 200, body: { granted: false } };
      },
    },
  });

  const response = await upgrade(created.hub, 'peerId=AERO-SLOTFAIL', '203.0.113.61');
  await created.settle();

  assert.equal(response.status, 503, '名额服务不可达必须在 accept 之前结束升级');
  assert.equal(response.webSocket, null, '503 不能带 webSocket，否则客户端会以为连上了');
  assert.equal(
    response.headers.get('Retry-After'),
    String(SIGNALING_QUOTA_UNAVAILABLE_RETRY_AFTER_SECONDS)
  );
  assert.equal(readSlotRows(created.db).length, 0, '不可达路径不得写入任何名额行');
  // 结构上 accept 早于名额判定，所以这里断言的是「服务端 socket 被 1013 关掉、没有 registered」，
  // 而不是「根本没 accept」：客户端拿到的是 503，不会把它当成一条可用的连接。
  const socket = created.sockets.at(-1);
  assert.ok(socket, 'socket 已 accept');
  assert.equal(socket.lastMessage(), null, '名额不可达时不得发出 registered');
  assert.equal(closedCode(socket), 1013, '僵尸连接必须被 1013 关闭');
  const events = created.metrics().map((entry) => entry.event);
  assert.ok(events.includes('signal_session_slot_unavailable'), '必须留一条可告警的指标');
  assert.ok(!events.includes('signal_session_slot_rejected'), '故障不能被记成「满了」');
});

test('接管时名额 RPC 丢响应：本次新铸的 slotId 必须按自己的 token 回收，不留孤儿行', async () => {
  // 每条连接（含接管）都新铸 slotId，所以 unavailable 分支无条件回收是安全的；早期实现
  // 沿用了「接管复用旧 slotId，删它等于删别人的名额」的旧假设写成 if (!isTakeover)，
  // 于是接管 + shard 0 抖动时每次都漏一行到 TTL，12 次后同出口全部收 4029。
  const reserves: { slotId: string; releaseToken: string }[] = [];
  const releases: { slotId: string; releaseToken: string | undefined }[] = [];
  const created = await createHub({
    shardCount: '2',
    shardName: 'signaling-shard-1',
    maxSessions: '1',
    signalingHub: {
      respond: (call) => {
        const body = call.body as
          | { action?: string; slotId?: string; releaseToken?: string }
          | null;
        if (call.url.endsWith('/internal/session-binding')) {
          return { status: 200, body: { allowed: true } };
        }
        if (call.url.endsWith('/internal/session-slot') && body?.action === 'release') {
          releases.push({ slotId: body.slotId ?? '', releaseToken: body.releaseToken });
          return { status: 200, body: { released: true } };
        }
        if (call.url.endsWith('/internal/session-slot') && body?.action === 'reserve') {
          reserves.push({
            slotId: body.slotId ?? '',
            releaseToken: body.releaseToken ?? '',
          });
          if (reserves.length === 1) return { status: 200, body: { granted: true } };
          return { status: 500, body: { error: 'shard 0 lost the response' } };
        }
        return { status: 200, body: {} };
      },
    },
  });

  const owner = serverOf((await upgrade(created.hub, 'peerId=AERO-SLOTORPHAN', '203.0.113.62')).webSocket);
  await created.settle();
  assert.equal(owner.lastMessage()?.type, 'registered', '第一条会话必须先注册成功');
  assert.equal(reserves.length, 1);

  // 接管同一条会话，但 shard 0 这次把响应丢了（500）。
  const takeover = await upgrade(created.hub, 'peerId=AERO-SLOTORPHAN', '203.0.113.63');
  await created.settle();

  assert.equal(takeover.status, 503, '名额服务不可达必须回 503，让客户端稍后重试');
  assert.equal(reserves.length, 2);
  const orphan = reserves[1]!;
  assert.notEqual(orphan.slotId, reserves[0]!.slotId, '接管也必须新铸 slotId，而不是复用旧会话那个');
  assert.equal(releases.length, 1, '接管路径也必须回收本次新铸的 slotId，否则每次抖动都漏一行');
  assert.equal(releases[0]!.slotId, orphan.slotId);
  assert.equal(releases[0]!.releaseToken, orphan.releaseToken, '回收必须带本次连接的 token');
  assert.notEqual(releases[0]!.slotId, reserves[0]!.slotId, '不能删掉旧会话（仍然在线）那一行');
  assert.equal(owner.lastMessage()?.type, 'registered', '接管失败不能影响仍在线的旧会话');
  assert.equal(owner.closed, null, '旧 socket 不该被这次失败的接管关掉');
});

test('接管方在名额 RPC 期间断开：旧会话的名额不能被这次放弃吞掉', async () => {
  // 安全评审 MF-1：reserve 里「判定通过就删旧行」+ 只回滚自己那一行，意味着接管方在
  // RPC 在途时断开（刷新/关标签/切网）会永久删掉旧会话的全局名额。旧会话还在收发，
  // 但计数少一条，且它的续期从此永远失败——分片模式下这是唯一的跨片上限，可被反复放大。
  // 现在 reserve 只把旧行排除在计数外，删行发生在 registered 投递成功之后的 replace。
  const handle: { current: Awaited<ReturnType<typeof createHub>> | null } = { current: null };
  const replacesSeen: { slotId: string; releaseToken: string }[] = [];
  let abortedTakeover = false;

  const created = await createHub({
    shardCount: '2',
    shardName: 'signaling-shard-1',
    maxSessions: '12',
    signalingHub: {
      respond: async (call) => {
        const body = call.body as
          | {
              action?: string;
              slotId?: string;
              clientKey?: string;
              releaseToken?: string;
              replaces?: { slotId?: string; releaseToken?: string };
            }
          | null;
        const current = handle.current!;
        const sql = () => createSqlite(current.db);
        if (body?.action === 'reserve') {
          const replaces =
            body.replaces?.slotId && body.replaces?.releaseToken
              ? { slotId: body.replaces.slotId, releaseToken: body.replaces.releaseToken }
              : undefined;
          if (replaces) {
            replacesSeen.push(replaces);
            // RPC 在途时客户端放弃：关机/刷新在真实环境里就是这样。
            const pending = current.sockets.at(-1);
            if (pending) {
              pending.close(1001, 'client aborted');
              current.hub.webSocketClose(pending as never);
              await current.settle();
              abortedTakeover = true;
            }
          }
          const granted = applySessionSlotReserve(sql(), {
            slotId: body.slotId ?? '',
            clientKey: body.clientKey ?? '',
            releaseToken: typeof body.releaseToken === 'string' ? body.releaseToken : '',
            ...(replaces ? { replaces } : {}),
            now: Date.now(),
            maxSessions: 12,
            ttlMs: SIGNALING_SESSION_SLOT_TTL_MS,
          });
          return { status: 200, body: { granted } };
        }
        if (body?.action === 'replace') {
          applySessionSlotReplaceCommit(sql(), {
            slotId: body.slotId ?? '',
            releaseToken: typeof body.releaseToken === 'string' ? body.releaseToken : '',
          });
          return { status: 200, body: { replaced: true } };
        }
        if (body?.action === 'release') {
          applySessionSlotRelease(
            sql(),
            body.slotId ?? '',
            typeof body.releaseToken === 'string' ? body.releaseToken : undefined
          );
          return { status: 200, body: { released: true } };
        }
        return { status: 200, body: { allowed: true } };
      },
    },
  });
  handle.current = created;

  const owner = serverOf(
    (await upgrade(created.hub, 'peerId=AERO-ABORTTAKE', '203.0.113.75')).webSocket
  );
  await created.settle();
  assert.equal(owner.lastMessage()?.type, 'registered');
  assert.equal(readSlotRows(created.db).length, 1, '旧会话先占一个名额');

  const takeover = await upgrade(created.hub, 'peerId=AERO-ABORTTAKE', '203.0.113.76');
  await created.settle();

  assert.equal(abortedTakeover, true, '用例必须真的在 RPC 在途时断开了接管方');
  assert.equal(replacesSeen.length, 1, '接管必须在 reserve 里声明要顶替旧会话的名额');
  // 服务端侧：升级仍成功（既有结构里 accept 早于名额判定），但没有任何 registered 发出。
  assert.equal(takeover.status, 101);
  assert.equal(serverOf(takeover.webSocket).lastMessage(), null, '放弃的接管不得投递 registered');
  assert.equal(owner.closed, null, '旧会话必须继续在线，不能被这次放弃关掉');
  const slots = readSlotRows(created.db);
  assert.equal(slots.length, 1, '旧会话的名额必须还在，实际被这次放弃吞掉了');
  assert.equal(slots[0]!.release_token, replacesSeen[0]!.releaseToken, '留下的必须是旧会话那一行');
  assert.equal(
    applySessionSlotRenew(createSqlite(created.db), {
      slotId: slots[0]!.slot_id,
      now: Date.now(),
      ttlMs: SIGNALING_SESSION_SLOT_TTL_MS,
    }),
    true,
    '旧会话的续期必须还能成功，否则全局计数会凭空虚少一条'
  );
});

test('席位补领失败的接管不得写 map：被 4029 拒绝后不能扣掉别人的会话名额', async () => {
  // 安全评审 A：同 IP 满额 + 一次注定失败的接管。接管先 plan 成 transfer（席位记在旧
  // socket 上），但在名额 RPC 的 await 里旧 socket 自己 unregister 了（它释放过一次），
  // 补领又被同 IP 的另一条新连接抢走 ⇒ seatTransferLost。旧实现仍然走 sendRegistered，
  // 把 clientBySocket 写进去；等它 4029 关闭时 unregisterSocket 无条件 release，
  // 于是扣掉的是另一条活会话的信用——每出口 12 会话上限可以被逐个放大。
  let reachedReserve = () => {};
  const reserveReached = new Promise<void>((resolve) => {
    reachedReserve = resolve;
  });
  let releaseReserve = () => {};
  const resumeReserve = new Promise<void>((resolve) => {
    releaseReserve = resolve;
  });
  let paused = false;

  const handle: { current: Awaited<ReturnType<typeof createHub>> | null } = { current: null };
  const created = await createHub({
    shardCount: '2',
    shardName: 'signaling-shard-1',
    // 进程内 limiter 只有 1 个席位；全局表放到 12，这样「第三方被拒」只可能来自 limiter，
    // 断言才能指向「被拒的接管有没有污染 clientBySocket」，而不是全局计数满。
    maxSessions: '1',
    signalingHub: {
      respond: async (call) => {
        const body = call.body as
          | {
              action?: string;
              slotId?: string;
              clientKey?: string;
              releaseToken?: string;
              replaces?: { slotId?: string; releaseToken?: string };
            }
          | null;
        const current = handle.current!;
        const sql = () => createSqlite(current.db);
        if (body?.action === 'reserve') {
          const replaces =
            body.replaces?.slotId && body.replaces?.releaseToken
              ? { slotId: body.replaces.slotId, releaseToken: body.replaces.releaseToken }
              : undefined;
          if (replaces && !paused) {
            paused = true;
            reachedReserve();
            await resumeReserve;
          }
          const granted = applySessionSlotReserve(sql(), {
            slotId: body.slotId ?? '',
            clientKey: body.clientKey ?? '',
            releaseToken: typeof body.releaseToken === 'string' ? body.releaseToken : '',
            ...(replaces ? { replaces } : {}),
            now: Date.now(),
            maxSessions: 12,
            ttlMs: SIGNALING_SESSION_SLOT_TTL_MS,
          });
          return { status: 200, body: { granted } };
        }
        if (body?.action === 'replace') {
          applySessionSlotReplaceCommit(sql(), {
            slotId: body.slotId ?? '',
            releaseToken: typeof body.releaseToken === 'string' ? body.releaseToken : '',
          });
          return { status: 200, body: { replaced: true } };
        }
        if (body?.action === 'release') {
          applySessionSlotRelease(
            sql(),
            body.slotId ?? '',
            typeof body.releaseToken === 'string' ? body.releaseToken : undefined
          );
          return { status: 200, body: { released: true } };
        }
        return { status: 200, body: { allowed: true } };
      },
    },
  });
  handle.current = created;

  // A：占住唯一的席位。
  const owner = serverOf(
    (await upgrade(created.hub, 'peerId=AERO-SEATLOST1', '203.0.113.95')).webSocket
  );
  await created.settle();
  assert.equal(owner.lastMessage()?.type, 'registered');

  // 接管方进来，在名额 RPC 里被暂停。
  const takeoverUpgrade = upgrade(created.hub, 'peerId=AERO-SEATLOST1', '203.0.113.95');
  await reserveReached;

  // RPC 在途时旧 socket 自己断开（刷新/切网）：它释放了席位，也删了自己的 map 条目。
  owner.close(1001, 'client aborted');
  created.hub.webSocketClose(owner as never);
  await created.settle();

  // 同 IP 的另一条新连接抢先补位：现在席位归它。
  const rival = serverOf(
    (await upgrade(created.hub, 'peerId=AERO-SEATLOST2', '203.0.113.95')).webSocket
  );
  await created.settle();
  assert.equal(rival.lastMessage()?.type, 'registered', '补位连接应该拿到席位');

  releaseReserve();
  await takeoverUpgrade;
  await created.settle();

  const takeoverSocket = serverOf((await takeoverUpgrade).webSocket);
  assert.equal(takeoverSocket.lastMessage()?.type, 'error');
  assert.equal(closedCode(takeoverSocket), 4029, '补领失败的接管必须收到 session 限流终态');

  // 运行时的回收点：socket 关闭回调。若上面写了 clientBySocket，这里就会扣掉 rival 的信用。
  created.hub.webSocketClose(takeoverSocket as never);
  await created.settle();

  const third = await upgrade(created.hub, 'peerId=AERO-SEATLOST3', '203.0.113.95');
  const thirdServer = serverOf(third.webSocket);
  assert.equal(
    closedCode(thirdServer) ?? thirdServer.lastMessage()?.code,
    4029,
    '席位仍归 rival：被拒的接管关闭后不得把它的名额还回去'
  );
});

test('registered 投递失败时不得提交 replace：旧会话的名额必须留着', async () => {
  // 安全评审 B：commit 必须排在 registered 真正投递成功之后。否则一次「接管方在同一刻断开」
  // 就会让 shard 0 先删掉旧行：旧会话仍在线，但它的全局名额没了，续期从此永远是 false。
  const peerId = 'AERO-REPLACEFAIL1';
  const ipOwner = '203.0.113.81';
  const ipTakeover = '203.0.113.82';
  const handle: { current: Awaited<ReturnType<typeof createHub>> | null } = { current: null };

  const created = await createHub({
    shardCount: '2',
    shardName: 'signaling-shard-1',
    signalingHub: {
      respond: async (call) => {
        const body = call.body as
          | {
              action?: string;
              slotId?: string;
              clientKey?: string;
              releaseToken?: string;
              replaces?: { slotId?: string; releaseToken?: string };
              lookups?: unknown[];
            }
          | null;
        const sql = () => createSqlite(handle.current!.db);
        if (body?.action === 'reserve') {
          const granted = applySessionSlotReserve(sql(), {
            slotId: body.slotId ?? '',
            clientKey: body.clientKey ?? '',
            releaseToken: typeof body.releaseToken === 'string' ? body.releaseToken : '',
            ...(body.replaces?.slotId && body.replaces?.releaseToken
              ? {
                  replaces: {
                    slotId: body.replaces.slotId,
                    releaseToken: body.replaces.releaseToken,
                  },
                }
              : {}),
            now: Date.now(),
            maxSessions: 12,
            ttlMs: SIGNALING_SESSION_SLOT_TTL_MS,
          });
          return { status: 200, body: { granted } };
        }
        if (body?.action === 'replace') {
          applySessionSlotReplaceCommit(sql(), {
            slotId: body.slotId ?? '',
            releaseToken: typeof body.releaseToken === 'string' ? body.releaseToken : '',
          });
          return { status: 200, body: { replaced: true } };
        }
        if (body?.action === 'release') {
          applySessionSlotRelease(
            sql(),
            body.slotId ?? '',
            typeof body.releaseToken === 'string' ? body.releaseToken : undefined
          );
          return { status: 200, body: { released: true } };
        }
        return { status: 200, body: { allowed: true } };
      },
    },
  });
  handle.current = created;

  const owner = serverOf((await upgrade(created.hub, `peerId=${peerId}`, ipOwner)).webSocket);
  await created.settle();
  assert.equal(owner.lastMessage()?.type, 'registered');
  const ownerSlot = readSlotRows(created.db);
  assert.equal(ownerSlot.length, 1, '旧会话必须占一个名额');
  const ownerToken = ownerSlot[0]!.release_token;

  // 让接管方的 registered 帧投递失败（客户端在 accept 后立刻断开）。
  FakeSocket.failSend = (data) => data.includes('"registered"');
  try {
    const takeover = await upgrade(created.hub, `peerId=${peerId}`, ipTakeover);
    assert.equal(takeover.status, 101);
    await created.settle();
    const takeoverSocket = serverOf(takeover.webSocket);
    assert.equal(takeoverSocket.lastMessage(), null, '投递失败时客户端不该收到任何帧');
  } finally {
    FakeSocket.failSend = null;
  }

  const slots = readSlotRows(created.db);
  assert.equal(slots.length, 1, '投递失败的那次接管不能把旧会话的名额删掉');
  assert.equal(slots[0]!.release_token, ownerToken, '留下的必须是旧会话自己那一行');
  assert.equal(
    applySessionSlotRenew(createSqlite(created.db), {
      slotId: slots[0]!.slot_id,
      now: Date.now(),
      ttlMs: SIGNALING_SESSION_SLOT_TTL_MS,
    }),
    true,
    '旧会话的续期必须还能成功'
  );
});

test('commit replace 的 shard 0 RPC 失败要记指标：静默失败会让名额账目永远漂移', async () => {
  // 安全评审 C：commit 只在 registered 投递成功后发生，它的失败没有客户端可见后果，
  // 所以必须留下结构化痕迹，否则「名额行没删掉」这类漂移在线上完全不可观测。
  const peerId = 'AERO-REPLACEFAIL2';
  const ipOwner = '203.0.113.91';
  const ipTakeover = '203.0.113.92';
  const handle: { current: Awaited<ReturnType<typeof createHub>> | null } = { current: null };

  const created = await createHub({
    shardCount: '2',
    shardName: 'signaling-shard-1',
    signalingHub: {
      respond: async (call) => {
        const body = call.body as
          | {
              action?: string;
              slotId?: string;
              clientKey?: string;
              releaseToken?: string;
              replaces?: { slotId?: string; releaseToken?: string };
            }
          | null;
        const sql = () => createSqlite(handle.current!.db);
        if (body?.action === 'reserve') {
          const granted = applySessionSlotReserve(sql(), {
            slotId: body.slotId ?? '',
            clientKey: body.clientKey ?? '',
            releaseToken: typeof body.releaseToken === 'string' ? body.releaseToken : '',
            ...(body.replaces?.slotId && body.replaces?.releaseToken
              ? {
                  replaces: {
                    slotId: body.replaces.slotId,
                    releaseToken: body.replaces.releaseToken,
                  },
                }
              : {}),
            now: Date.now(),
            maxSessions: 12,
            ttlMs: SIGNALING_SESSION_SLOT_TTL_MS,
          });
          return { status: 200, body: { granted } };
        }
        if (body?.action === 'replace') {
          // shard 0 抖动：commit 拿不到确认。
          return { status: 500, body: { error: 'storage unavailable' } };
        }
        if (body?.action === 'release') {
          applySessionSlotRelease(
            sql(),
            body.slotId ?? '',
            typeof body.releaseToken === 'string' ? body.releaseToken : undefined
          );
          return { status: 200, body: { released: true } };
        }
        return { status: 200, body: { allowed: true } };
      },
    },
  });
  handle.current = created;

  const owner = serverOf((await upgrade(created.hub, `peerId=${peerId}`, ipOwner)).webSocket);
  await created.settle();
  assert.equal(owner.lastMessage()?.type, 'registered');

  const takeover = await upgrade(created.hub, `peerId=${peerId}`, ipTakeover);
  assert.equal(takeover.status, 101);
  const takeoverSocket = serverOf(takeover.webSocket);
  await created.settle();

  assert.equal(takeoverSocket.lastMessage()?.type, 'registered', 'commit 失败不影响客户端拿到 registered');
  assert.equal(
    created.metrics().filter((metric) => metric.event === 'signal_session_slot_replace_failed').length,
    1,
    'commit replace 的失败必须记一条指标'
  );
});
test('口令重登记撞车：旧活跃码必须原样保留，只有分配成功后才清理自己的旧码', async () => {
  const created = await createHub({ shardCount: '1' });

  const hashA = 'a'.repeat(64);
  const ownerProof = await establishShareCodeOwnership(created, 'peer-code-owner', 'a');
  const intruderProof = await establishShareCodeOwnership(created, 'peer-code-intruder', 'b');

  const first = await callShareCodeStore(created, {
    op: 'create',
    peerId: 'peer-code-owner',
    secretHash: hashA,
    code: '111111',
    sessionProof: ownerProof,
  });
  assert.equal(first.status, 200);

  // 另一个 peerId 抢同一张自定义码：必须 409，且不能把 owner 的码删掉。
  const taken = await callShareCodeStore(created, {
    op: 'create',
    peerId: 'peer-code-intruder',
    secretHash: 'b'.repeat(64),
    code: '111111',
    sessionProof: intruderProof,
  });
  assert.equal(taken.status, 409);

  const ownerLookup = await callShareCodeStore(created, { op: 'lookup', code: '111111' });
  assert.equal(ownerLookup.status, 200, '撞车失败不能销毁别人的活跃码');
  const ownerBody = (await ownerLookup.json()) as { peerId?: string } | null;
  assert.equal(ownerBody?.peerId, 'peer-code-owner');

  // 同一 peerId 换码成功后才清理旧码：旧码应当失效，新码可用。
  const second = await callShareCodeStore(created, {
    op: 'create',
    peerId: 'peer-code-owner',
    secretHash: hashA,
    code: '222222',
    sessionProof: ownerProof,
  });
  assert.equal(second.status, 200);
  assert.equal((await callShareCodeStore(created, { op: 'lookup', code: '111111' })).status, 404);
  assert.equal((await callShareCodeStore(created, { op: 'lookup', code: '222222' })).status, 200);
});

test('创建口令必须证明 peerId 归属：无 proof / 伪造 proof / 无绑定一律 403，合法会话正常创建', async () => {
  const created = await createHub({ shardCount: '1' });
  const ownerHash = 'c'.repeat(64);
  const ownerProof = await establishShareCodeOwnership(created, 'peer-code-owner', 'c');

  // 合法会话 + 当前 proof：正常创建。
  const legit = await callShareCodeStore(created, {
    op: 'create',
    peerId: 'peer-code-owner',
    secretHash: ownerHash,
    code: '111111',
    sessionProof: ownerProof,
  });
  assert.equal(legit.status, 200);

  // 旧顺序：不带 proof 的同 peerId 创建（换码/续期）一律 403。
  const noProof = await callShareCodeStore(created, {
    op: 'create',
    peerId: 'peer-code-owner',
    secretHash: ownerHash,
    code: '222222',
  });
  assert.equal(noProof.status, 403);

  // 伪造 proof：格式合法但与绑定摘要不符，拒绝。
  const forged = await callShareCodeStore(created, {
    op: 'create',
    peerId: 'peer-code-owner',
    secretHash: 'd'.repeat(64),
    sessionProof: 'e'.repeat(64),
  });
  assert.equal(forged.status, 403);

  // 没有任何有效会话绑定的 peerId：即使 proof 格式合法也必须拒绝（攻击者抢注的窄窗口正是这条）。
  const unbound = await callShareCodeStore(created, {
    op: 'create',
    peerId: 'peer-code-unbound',
    secretHash: 'f'.repeat(64),
    sessionProof: 'e'.repeat(64),
  });
  assert.equal(unbound.status, 403);

  // 被拒的请求不能留下口令记录，也不能动到合法会话的已有口令。
  assert.equal((await callShareCodeStore(created, { op: 'lookup', code: '222222' })).status, 404);
  const ownerLookup = await callShareCodeStore(created, { op: 'lookup', code: '111111' });
  assert.equal(ownerLookup.status, 200);
  assert.equal(((await ownerLookup.json()) as { peerId?: string } | null)?.peerId, 'peer-code-owner');
});

test('offer 限流的 error 必须带上 retryAfterMs：客户端据此显示倒计时而不是「立刻可重试」', async () => {
  const { hub, settle } = await createHub();

  // 独立 IP，避免与其它用例的限流桶互相污染。
  const sender = serverOf((await upgrade(hub, 'peerId=AERO-OFRLMT01', '192.0.2.201')).webSocket);
  const target = serverOf((await upgrade(hub, 'peerId=AERO-OFRLMT02', '192.0.2.201')).webSocket);
  assert.equal(sender.lastMessage()?.type, 'registered');

  const limit = SIGNALING_OFFER_RATE_LIMIT.maxAttemptsPerClientWindow;
  for (let index = 0; index < limit; index += 1) {
    await sendFrame(hub, sender, {
      type: 'offer',
      targetPeerId: 'AERO-OFRLMT02',
      connectionId: `conn-${index}`,
      kind: 'data',
    });
  }
  await settle();
  assert.equal(
    sender.sent.filter((frame) => JSON.parse(frame.data).code === 'rate-limited').length,
    0,
    '配额之内的 offer 不能被限流'
  );

  // 超配额的那一条：error 必须带 retryAfterMs，且落在静默期内（> 0、不超过 blockMs）。
  await sendFrame(hub, sender, {
    type: 'offer',
    targetPeerId: 'AERO-OFRLMT02',
    connectionId: 'conn-over',
    kind: 'data',
  });
  await settle();

  const limited = sender.lastMessage() as
    | { type?: string; code?: string; retryAfterMs?: number; limit?: string }
    | null;
  assert.equal(limited?.type, 'error');
  assert.equal(limited?.code, 'rate-limited');
  // 层级必须写明：观众侧要据此区分「等一会儿」与「同网络别的设备占着名额」。
  assert.equal(limited?.limit, 'offer', 'offer 限流必须标 limit=offer');
  assert.equal(typeof limited?.retryAfterMs, 'number', '限流拒绝必须给出建议等待时长');
  assert.ok((limited?.retryAfterMs ?? 0) > 0, 'retryAfterMs 必须为正数');
  assert.ok(
    (limited?.retryAfterMs ?? Infinity) <= SIGNALING_OFFER_RATE_LIMIT.blockMs,
    'retryAfterMs 不能超过静默期'
  );
  assert.equal(target.sent.filter((frame) => JSON.parse(frame.data).type === 'offer').length, limit);
});

test('分片模式下空白口令不能跳过「该 peerId 已被分享占用」的判定', async () => {
  // 分片模式里 share_codes 只住在 shard 0，本片要先回源问「这个 peerId 有没有主」。
  // 旧实现按**原始** code 判「有没有码」：`code: '   '` 是 truthy，于是这次 peerId 问询
  // 被整个跳过；而 registry 里 `normalizeShareCode('   ')` 等于没有码，于是走无凭证分支、
  // 查不到占用 → 放行。结果是先连上的人可以占住发送方的 peerId，接收方 rendezvous 之后
  // 连到的是它。判据必须用 normalize 之后的值。
  const bound = {
    code: '424242',
    peerId: 'AERO-BOUND001',
    secretHash: hash('e'),
    expiresAt: Date.now() + 3_600_000,
  };
  const lookupRecords = (call: RpcCall): RpcResult => {
    const lookups = (call.body as { lookups?: { kind?: string; value?: string }[] } | null)?.lookups ?? [];
    return {
      status: 200,
      body: {
        records: lookups.map((lookup) =>
          lookup.kind === 'peerId' && lookup.value === bound.peerId ? bound : null
        ),
      },
    };
  };
  const respond = (call: RpcCall): RpcResult => {
    if (call.url.endsWith(SHARE_CODE_LOOKUP_URL)) return lookupRecords(call);
    if (call.url.endsWith('/internal/session-binding')) return { status: 200, body: { allowed: true } };
    return { status: 200, body: { granted: true, delivered: true } };
  };

  const blankCode = await createHub({
    shardCount: '2',
    shardName: 'signaling-shard-1',
    shareCodeLookup: 'stub',
    signalingHub: { respond },
  });
  const blankCredentials = encodeWsCredentials({ code: '   ' });
  const rejected = await upgrade(blankCode.hub, 'peerId=AERO-BOUND001', '198.51.100.241', {
    'Sec-WebSocket-Protocol': `${blankCredentials.baseProtocol}, ${blankCredentials.protocol}`,
  });
  await blankCode.settle();

  assert.equal(rejected.status, 101, '拒绝路径先 accept 再回 error 帧');
  const rejectedServer = serverOf(rejected.webSocket);
  assert.equal(rejectedServer.lastMessage()?.type, 'error', '空白口令不得注册成功');
  assert.equal(rejectedServer.lastMessage()?.code, 'unauthorized');
  assert.equal(closedCode(rejectedServer), 4009);
  assert.equal(readSlotRows(blankCode.db).length, 0, '被拒的连接不得占用任何名额');
  const peerIdQueries = blankCode
    .rpcCalls!.filter((call) => call.url.endsWith(SHARE_CODE_LOOKUP_URL))
    .flatMap((call) => (call.body as { lookups?: { kind?: string }[] }).lookups ?? [])
    .filter((lookup) => lookup.kind === 'peerId');
  assert.equal(peerIdQueries.length, 1, '判据用 normalize 后的值才会发出 peerId 问询');

  // 控制组：同一个 peerId 完全不凭证也必须被拒——证明上面的 mock 绑定真的可达，
  // 而不是「守卫被咨询时也不生效」的假绿。
  const control = await createHub({
    shardCount: '2',
    shardName: 'signaling-shard-1',
    shareCodeLookup: 'stub',
    signalingHub: { respond },
  });
  const bare = await upgrade(control.hub, 'peerId=AERO-BOUND001', '198.51.100.242');
  await control.settle();
  const bareServer = serverOf(bare.webSocket);
  assert.equal(bareServer.lastMessage()?.code, 'unauthorized');
  assert.equal(closedCode(bareServer), 4009);
});

test('分片模式下口令回源不可达：升级回 503 + Retry-After，而不是当成「没人占用」', async () => {
  // 这条查询回答的是「这个 peerId 有没有主」。失败按「没查到」放行的后果比可用性更严重：
  // shard 0 一抖动，任何人只要重试就能以接收方身份抢占发送方的 peerId。
  const created = await createHub({
    shardCount: '2',
    shardName: 'signaling-shard-1',
    shareCodeLookup: 'stub',
    signalingHub: {
      respond: (call) => {
        if (call.url.endsWith(SHARE_CODE_LOOKUP_URL)) return { status: 500, body: { error: 'boom' } };
        return { status: 200, body: { allowed: true, granted: true } };
      },
    },
  });

  const response = await upgrade(created.hub, 'peerId=AERO-LOOKUPFAIL', '198.51.100.243');
  await created.settle();

  assert.equal(response.status, 503, '回源不可达必须在 accept 之前结束升级');
  assert.equal(response.webSocket, null, '503 不能带 webSocket');
  assert.equal(
    response.headers.get('Retry-After'),
    String(SIGNALING_SHARE_CODE_LOOKUP_UNAVAILABLE_RETRY_AFTER_SECONDS)
  );
  assert.equal(created.sockets.length, 0, '不确定归属的连接不得被 accept');
  assert.equal(readSlotRows(created.db).length, 0, '不可达路径不得写名额');
  const events = created.metrics().map((entry) => entry.event);
  assert.ok(events.includes('signal_share_code_lookup_unavailable'), '必须留一条可告警的指标');
});

test('分片模式下口令回源抛错：同样 503，不得退化成无凭证注册', async () => {
  const created = await createHub({
    shardCount: '2',
    shardName: 'signaling-shard-1',
    shareCodeLookup: 'stub',
    signalingHub: {
      respond: (call) => {
        if (call.url.endsWith(SHARE_CODE_LOOKUP_URL)) throw new Error('shard 0 unreachable');
        return { status: 200, body: { allowed: true, granted: true } };
      },
    },
  });

  const response = await upgrade(created.hub, 'peerId=AERO-LOOKUPTHROW', '198.51.100.244');
  await created.settle();

  assert.equal(response.status, 503);
  assert.equal(response.webSocket, null);
  assert.equal(created.sockets.length, 0);
});

// ---- 非法帧与已关闭 socket 的投递 ----

test('webSocketMessage：JSON null 等非对象帧回 invalid-message，不得抛异常打断 DO', async () => {
  const { hub } = await createHub();
  const sender = serverOf((await upgrade(hub, 'peerId=AERO-NULLFRAME1', '203.0.113.60')).webSocket);
  assert.equal(sender.lastMessage()?.type, 'registered');
  const before = sender.sent.length;

  for (const raw of ['null', '[]', '123', '"ping"']) {
    await hub.webSocketMessage(sender as never, raw);
    const frame = sender.lastMessage();
    assert.equal(frame?.type, 'error', `非对象帧 ${raw} 必须得到 error 而不是抛异常`);
    assert.equal(frame?.code, 'invalid-message');
    assert.equal(closedCode(sender), undefined, '非法帧不应关闭连接');
  }
  assert.equal(sender.sent.length, before + 4);

  // 连接仍可正常工作。
  await sendFrame(hub, sender, { type: 'ping' });
  assert.equal(sender.lastMessage()?.type, 'pong');
});

test('本地投递：目标 socket send 抛错时按未投递处理，发送方收到 peer-unavailable', async () => {
  const { hub, settle } = await createHub();
  const sender = serverOf((await upgrade(hub, 'peerId=AERO-DELIVERR1', '203.0.113.61')).webSocket);
  const target = serverOf((await upgrade(hub, 'peerId=AERO-DELIVERR2', '203.0.113.61')).webSocket);
  assert.equal(target.lastMessage()?.type, 'registered');
  const before = sender.sent.length;

  FakeSocket.failSend = (data) => data.includes('"candidate":"boom"');
  try {
    await sendFrame(hub, sender, {
      type: 'ice-candidate',
      targetPeerId: 'AERO-DELIVERR2',
      connectionId: 'conn-boom',
      kind: 'data',
      candidate: 'boom',
    });
    await settle();
  } finally {
    FakeSocket.failSend = null;
  }

  assert.equal(sender.sent.length, before + 1, '投递失败不能静默吞掉');
  const error = sender.lastMessage();
  assert.equal(error?.type, 'error');
  assert.equal(error?.code, 'peer-unavailable');
  assert.equal(error?.connectionId, 'conn-boom');
  assert.equal(error?.targetPeerId, 'AERO-DELIVERR2');
});

test('跨片接收端：目标 socket send 抛错时回 200 delivered:false，不把内部 fetch 打成 500', async () => {
  const { hub } = await createHub();
  const target = serverOf((await upgrade(hub, 'peerId=AERO-DELIVERR3', '203.0.113.62')).webSocket);
  assert.equal(target.lastMessage()?.type, 'registered');

  const deliver = () =>
    hub.fetch(
      new Request('https://signaling.internal/internal/deliver-signaling', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetPeerId: 'AERO-DELIVERR3',
          message: JSON.stringify({ type: 'ice-candidate', candidate: 'boom' }),
        }),
      })
    ) as unknown as Promise<FakeResponse>;

  FakeSocket.failSend = (data) => data.includes('"candidate":"boom"');
  try {
    const response = await deliver();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { delivered: false });
  } finally {
    FakeSocket.failSend = null;
  }
});

test('会话名额拒绝帧发不出去时：升级仍以 101 + 4029 结束，不让异常逃出 fetch', async () => {
  const { hub } = await createHub({ maxSessions: '1' });
  const first = serverOf((await upgrade(hub, 'peerId=AERO-HUB2SEND01', '203.0.113.63')).webSocket);
  assert.equal(first.lastMessage()?.type, 'registered');

  FakeSocket.failSend = (data) => data.includes('"code":"rate-limited"');
  let response: FakeResponse;
  try {
    response = await upgrade(hub, 'peerId=AERO-HUB2SEND02', '203.0.113.63');
  } finally {
    FakeSocket.failSend = null;
  }
  const secondServer = serverOf(response.webSocket);
  assert.equal(response.status, 101);
  assert.equal(closedCode(secondServer), 4029, '发帧失败不影响终态关闭');
});

test('会话冲突帧发不出去时：仍关闭 4010 并留下冲突遥测', async () => {
  const { hub, metrics } = await createHub();
  const owner = serverOf(
    (await upgrade(hub, `peerId=AERO-CONFLICTS1&sessionSecretHash=${hash('a')}`, '203.0.113.64')).webSocket
  );
  assert.equal(owner.lastMessage()?.type, 'registered');

  FakeSocket.failSend = (data) => data.includes('"code":"session-conflict"');
  let attacker: FakeResponse;
  try {
    attacker = await upgrade(hub, 'peerId=AERO-CONFLICTS1', '203.0.113.65');
  } finally {
    FakeSocket.failSend = null;
  }
  const attackerServer = serverOf(attacker.webSocket);
  assert.equal(attacker.status, 101);
  assert.equal(closedCode(attackerServer), 4010);
  assert.equal(owner.closed, null, '在位会话不受影响');
  assert.ok(metrics().some((entry) => entry.event === 'signal_session_conflict'));
});
