# 规模化设计：信令分片与屏幕共享 SFU 演进

范围：信令 Durable Object 分片、屏幕共享 mesh → SFU 适配层与切换时机、TURN 成本模型、明确不做项，以及当前已落地与未决演进状态。

本文件只回答三件事：现在的天花板在哪、两条演进路线各自要动什么、按什么顺序落地以及怎么回滚。

> 证据约定：本文用模块与符号名指代代码位置（不硬编码易漂移的行号）。凡标「需核对」的厂商单价或免费额度必须在使用前查官方定价页。

---

## 1. 现状证据

### 1.1 部署与信令拓扑

- 单个 Worker `aerodrop`，入口 `src/worker.ts`（HTTP 路由与 `export { SignalingHub }`）、`src/turn.ts`（ICE/TURN 签发与缓存）、`src/signalingHub.ts`（`SignalingHub` Durable Object），静态资源 `./dist` 且 `run_worker_first: true`（`wrangler.jsonc`）。
- **信令默认是全局单例 Durable Object**（`SIGNALING_SHARD_COUNT` 未设置时为 1，片名由 `services/signaling/shardRouting.ts` 决定，shard 0 为 `global-signaling-hub`）。Worker 入口对 DO 的三类调用各自用途不同：
  - `/api/ice-config` 的全局限流计数（`ICE_LIMIT_DO_URL`），唯一的跨 colo 共享计数器；
  - `/ws-signaling` 的 WebSocket 升级转发；
  - `callShareCodeStore`，即 `/api/share-code` 系列接口落到 `SHARE_CODE_DO_URL`。
- 同一个 DO 内部还处理 `SHARE_CODE_DO_PATH = '/internal/share-codes'`：**口令存储与 WebSocket 信令共享同一实例**。
- 信令消息按 `targetPeerId` 点对点转发（查 `sessionsByPeer`，找不到回 `peer-unavailable`）。没有广播，单条消息成本与观众数无关。
- `/api/ice-config` 结果有 **isolate 级缓存**，不是每次请求都现签 TURN 凭证。
- 分享口令接口有**每 isolate** 的固定窗口预算（POST 10/10s、GET 30/10s，见 `services/shareCodeRateLimitPolicy.ts`），**不是**跨 colo 的硬闸门；未知码枚举另由 shard 0 的全局未知码预算兜底（`constants/signaling.ts` 的 `UNKNOWN_SHARE_CODE_BUDGET`）。

### 1.2 连接、限流与身份

- 每客户端并发信令会话上限 `MAX_ACTIVE_SIGNALING_SESSIONS_PER_CLIENT = 12`（`services/signalingRateLimitPolicy.ts`），DO 构造时可用 env `SIGNALING_MAX_SESSIONS_PER_CLIENT` 覆盖。
- 单例模式下计数存在 DO 实例内存 map，休眠后从 WebSocket attachment 重建；分片模式（`>1`）下改由 shard 0 的 `signaling_session_slots` 全局名额表原子计数（见 §2.4 与 §8）。
- 会话身份：口令绑定随机 `peerId`，HMAC 校验在 `SignalingHub`；同 `peerId` 的会话替换由 `services/signaling/sessionBinding.ts` 校验，首次注册使用 `sessionSecretHash`，后续轮换为服务端签发的 `sessionProof`（经 `Sec-WebSocket-Protocol` / `registered` 帧传递）。

### 1.3 屏幕共享是星形 mesh

- 观众的媒体连接由观众侧发起（`components/ScreenShare.tsx` 的 `peer.call(sharerId)`），分享端对每个观众 answer。拓扑是以分享端为中心的星形，不是观众之间的全网状。
- 同时观众数上限 `SCREEN_SHARE_LIMITS.MAX_VIEWERS = 6`（`constants/transfer.ts`），超过后由分享端直接关闭新 call。
- 码率是区间而非固定档位（`services/screenShare/bitratePolicy.ts`），并按 16 Mbps 聚合上行预算与观众数分摊，中继受 `SCREEN_SHARE_RELAY_BITRATE_CAP = 8_000_000` 约束。
- 分享端 `getStats()` 读取 `outbound-rtp` / `remote-inbound-rtp`，并通过 `selectedCandidatePair` 算出每个观众是否走中继（`peerRelayRef`）；但尚未聚合上报 relay 比例，也尚未采集分享端 `availableOutgoingBitrate`（后者目前只在文件传输侧读取）。
- 文件传输是 1:1 单连接，与屏幕共享的多人 fanout 是两条独立路径。

### 1.4 TURN 签发

- `/api/ice-config` 的 TTL 与边界统一定义在 `constants/signaling.ts`（默认 3600s，范围 60–86400s）。
- 结果经 `createIceConfigPayload` 归一化，`hasTurn` 只表示「配置里含 TURN 服务器」，**不代表实际走了中继**。
- Cloudflare TURN 与自建 TURN 的 `iceServers` 合并下发，并过滤 TURN/UDP（仅保留 TURN/TCP 与 TURN/TLS）；自建入口配置在 `wrangler.jsonc`。

### 1.5 现在的天花板

| 约束 | 现状 | 先撞到的场景 |
| --- | --- | --- |
| 分享端上行 | 每个观众一条独立上行，6 观众 × 实际码率 | 家宽上行 20–50 Mbps、观众 4–6 人时接近饱和 |
| 单 DO 吞吐 | 默认单例 DO 承载信令、口令存储、全局计数 | 高峰时注册/转发/心跳/口令读写互相排队 |
| 单 DO 爆炸半径 | 实例不可用时全局信令中断（已有 P2P 连接不断） | DO 重启/迁移时新会话与重连失败 |
| 观众席位数 | 硬上限 6，名额按 call 占位 | 教学/演示 10+ 观众无解 |
| TURN 账单 | 走中继的那部分观众，每人一份 egress | 中继比例升高时随「观众数 × 时长」线性涨 |

关键判断：**文件传输不需要动**（1:1，mesh 已是终局）；需要演进的是「一对多屏幕共享」和「信令分片平滑扩容」。

---

## 2. 方案 A：保持 mesh，先做信令分片（低风险）

### 2.1 目标

不动媒体拓扑，把单例 DO 拆成 N 个分片。解决 §1.5 的「单 DO 吞吐」与「爆炸半径」，观众数上限仍是 6。

### 2.2 分片键：只按 peerId

现状里唯一稳定的归属键是 `peerId`（随机、全局唯一），信令投递也只看 `targetPeerId`。因此注册与转发必须用同一把键：

```text
shardOf(peerId) = rendezvousHash(peerId, shards)   // 确定性映射；N 只增不减见 §2.5
```

- 注册时把会话记到 `shardOf(peerId)`；发 offer/answer/ICE 时由发送方 shard 计算 `shardOf(targetPeerId)`，不是本片就 `stub.fetch()` 转发到目标片，目标片查不到回 `peer-unavailable`。
- **不要**另加「按 clientKey 注册」的分片维度：那会让「A 呼叫 B」落到错误分片，路由失效。
- 会话替换（`sessionSecretHash` / `sessionProof`）的判定必须发生在权威副本（目前收归 shard 0），且只判一次，避免双片竞态。

### 2.3 口令存储独立（低风险后续拆分）

- 将 `/internal/share-codes` 从 `SignalingHub` 拆成独立 DO（如 `ShareCodeRegistrar`），口令读写不再与 WS 抢实例。
- **风险点**：WS 握手需查 `share_codes` / `share_code_tombstones` 做 `resolveShareCodeRegistration`，拆分后每次 WS 注册产生跨 DO RPC，必须配合每客户端握手预算（已落地 `services/signaling/handshakeBudget.ts`）与批量合并查询（已落地 `services/signaling/shareCodeLookupBatch.ts`）。
- 迁移期必须保留墓碑语义（注销/自然到期写 `share_code_tombstones`，24h 内重绑仍要求原凭证）。

### 2.4 限流计数：全局名额表 / 独立计数 DO

- 单例模式下计数在 DO 内存；分片后若每片各计，上限会膨胀为 `12 × N`。
- 做法：由 shard 0（或未来独立的 `Counters` DO）维护原子化的全局名额表（两阶段 reserve / replace / release + per-connection `release_token` + TTL 巡检兜底），确保并发接管不吞名额、不越限。

### 2.5 兼容与迁移

- env 开关 `SIGNALING_SHARD_COUNT`，缺省 `1`（单例路径）。**shard 0 沿用 `global-signaling-hub`**，新片命名 `signaling-shard-<i>`（i ≥ 1）。
- `>1` 且需要动态扩容时，需要 **peerId → shard 的目录/租约（含 fencing token）**：迁移期旧片拒绝新注册，接受显式 claim 迁移；分片数只增不减，采用 rendezvous hashing 最小化重排。
- **WebSocket 不能迁移**：已建立的连接留在旧片直到断开，扩缩容期间旧连接靠客户端重连过渡（已有 P2P 连接不断）。
- DO migration 只需为新 class 增加 `new_sqlite_classes`，不重命名现有 class。

### 2.6 取舍

- 收益：吞吐随 N 改善；单点故障爆炸半径缩小到 1/N（不提供故障转移）。
- 代价：跨片转发多一次 DO 调用；目录/租约与 fencing 是新增失败面；观众数上限与上行瓶颈完全未解决。

---

## 3. 方案 B：屏幕共享引入 SFU 适配层（解决上行与观众数）

### 3.1 目标

把「分享端上行 = N × 码率」变成「分享端上行 = 1 × 码率」，观众数上限从 6 提到数十，并保留 mesh 作为降级路径。

### 3.2 抽象边界

先将媒体出口抽象为统一接口，组件只依赖接口：

```ts
// services/screenShare/transport.ts（规划接口）
export type ScreenShareTransportKind = 'mesh' | 'sfu';

export interface ScreenSharePublisher {
  start(stream: MediaStream): Promise<void>;
  applyQuality(level: ScreenShareQualityLevel): Promise<void>;
  stop(): Promise<void>;
  getStats(): Promise<{ viewers: number; bitrateBps: number; rttMs: number; availableOutgoingBitrateBps: number | null }>;
}

export interface ScreenShareTransport {
  readonly kind: ScreenShareTransportKind;
  createPublisher(options: { maxViewers: number }): Promise<ScreenSharePublisher>;
  /** 传入分享链接里的口令；实现内部用它换取该观众专属的入会凭证。 */
  joinAsViewer(input: { shareToken: string }): Promise<{ stream: MediaStream; leave(): void }>;
}
```

- `mesh` 实现包装现有 `PeerRuntime` 逻辑；`sfu` 实现只依赖供应商 SDK 的 publish / subscribe / stats。
- 选择点放在与 `services/connectionPolicy.ts` 同级的策略函数（如 `resolveScreenShareTransport`），不在组件里分叉。
- `getStats()` 需补上 `availableOutgoingBitrate` 供 §3.4 判据使用。

### 3.3 供应商取舍

| | Cloudflare Realtime（原 Calls） | LiveKit |
| --- | --- | --- |
| 与现有栈 | 同账号、同 Worker 生态，TURN 已用 Cloudflare | 独立服务，需新账号与密钥管理 |
| 客户端 | WebRTC（SDP 由服务端协商），需新 SDK | 官方 JS SDK，`Room`/`Track` 抽象完整 |
| 计费口径 | 以官方定价页为准（TURN 与 SFU 同属 Realtime） | 参与分钟 + 流量；可自托管 |
| 锁定风险 | 中（Cloudflare 特有 API 形状） | 低（可自托管，协议层可替换） |
| 自托管 | 否 | 是（可跑在现有 coturn 同机） |

建议：**接口先行、实现二选一**。先落 mesh-only 实现保证行为不变，待观测数据齐备后再接 SFU。

### 3.4 切换时机（部分输入尚不存在）

已有输入：观众数（分享端活跃 call）、单观众 relay 判定（`selectedCandidatePair`）、`/api/ice-config` 的 `relayRecommended`。
尚缺输入：分享端 `availableOutgoingBitrate`、聚合 relay 比例指标、单位时长成本。

切换判据（按会话、在分享开始时决定一次，不中途切换）：
- 观测补齐前：观众数达 `MAX_VIEWERS = 6` 且出现拒绝，或活跃观众 relay 比例 ≥ 2/3 且观众 ≥ 3。
- 观测补齐后：叠加「上行余量 < 观众数 × 目标码率 × 80%」。

### 3.5 成本模型

变量：`B` 单观众码率（bps）、`N` 观众数、`T` 时长（秒）、`r` 实际走 TURN 的比例（0–1，非 `hasTurn`）。

```text
mesh:
  uplink_mesh = N × B × T / 8          // 分享端上行
  turn_egress = r × N × B × T / 8      // 仅中继部分计费；P2P 直连免费

SFU:
  uplink_sfu  = B × T / 8              // 分享端单路上行
  sfu_egress  = N × B × T / 8          // SFU 分发计费（除非自托管）
  turn_egress = r' × N × B × T / 8     // 观众与 SFU 间仍需中继的比例 r'
```

结论：**同价时 mesh 在 `r < 1` 时更便宜**；SFU 的收益是解除分享端上行与 6 人上限，而不是省钱。

### 3.6 迁移与回滚

- 双路径常驻：默认 `mesh`，`sfu` 仅在 env 开关 + 供应商健康检查通过时启用；publish 失败时仅在建连阶段回落 `mesh`。
- 观众需独立的 SFU token 签发端点（不直接复用 `/api/share-code`），分享链接格式保持不变。
- 回滚：关开关即回到 mesh，无持久状态迁移。

---

## 4. 分阶段落地顺序

1. **观测补齐**：补 `availableOutgoingBitrate`、聚合 relay 比例、观众数/时长指标。
2. **全局限流计数**：将 12 会话与 ice-config 全局计数稳定在共享账本/独立计数 DO（shard 0 全局表已先行落地）。
3. **口令存储拆分**：先有握手预算与批量查询（已落地），再按需拆独立 Registrar DO。
4. **信令分片平滑扩容**：补齐目录/租约 + fencing 后，再将 `SIGNALING_SHARD_COUNT` 从 1 增至 N。
5. **mesh 出口抽象**：`ScreenShareTransport` 先接 mesh，以 `e2e/screenshare.spec.ts` 兜底零行为变化。
6. **SFU 实现与灰度**：按会话开关灰度，验证上行、观众数与单位时长成本，不达标则切回 mesh。

---

## 5. 明确不做（及原因）

| 不做项 | 原因 |
| --- | --- |
| 观众之间全 mesh | 上行随 N² 增长，比星形更差 |
| 在 Worker 里做媒体转发 | Workers 不适合长连接媒体面；需专用 SFU |
| 自研 SFU | 单人维护成本过高（NAT/拥塞控制/Simulcast） |
| 文件传输改多播/分片中继 | 1:1 已是终局，改动收益远小于风险 |
| 分片数支持缩容 | 键重排且无法迁移既有 WS；分片数只增不减 |
| 录制 / 转码 / 云端存储 | 违背「即开即用、数据不落盘」定位 |
| 上行未解前强行调高 `MAX_VIEWERS` | 只会让全部观众一起卡顿 |

注：Durable Object 的 `locationHint` 仅为首次创建的 best-effort 提示，不构成动态多区域迁移方案。

---

## 6. 风险清单

- **跨片转发丢消息**：目标不在本片且转发失败时必须回 `peer-unavailable`，不可静默丢弃。
- **同一 peerId 双片持有**：扩容前必须补齐目录租约 + fencing token。
- **限额随分片翻倍**：分片模式下严禁回退为每片独立内存计数。
- **口令双读窗口不一致**：拆分口令存储时 revoke 必须同步，避免已注销口令被 resume。
- **SFU 供应商锁定**：供应商特有概念不得越过 `services/screenShare/transport.ts`。
- **成本失控**：SFU 与 TURN 均按流量计费，上线前必须具备会话级与账号级预算上限。

---

## 7. 与现有模块的衔接

- `services/signaling/sessionBinding.ts` 与 `services/signaling/sessionStore.ts` 提供会话身份绑定与 proof 轮换，是分片安全接管的前置。
- `e2e/screenshare.spec.ts` 是媒体出口抽象（`ScreenShareTransport`）的行为安全网。
- `services/send/senderSession.ts` 仅服务文件传输发送端；屏幕共享会话编排后续拆离时应独立落在 `services/screenShare/` 下。

---

## 8. 当前架构状态与未决演进项

### 已落地基础（方案 A 前置与信令加固）
- **身份与凭证**：`sessionSecretHash` 首次绑定 + `sessionProof` 轮换（读改写防并发覆盖、10 分钟宽限期、WS 凭证移至 `Sec-WebSocket-Protocol`），权威绑定表收归 shard 0（`services/signaling/sessionBinding.ts`、`sessionStore.ts`、`wsCredentialTransport.ts`）。
- **分片路由与跨片投递**：`services/signaling/shardRouting.ts`（rendezvous hashing，`SIGNALING_SHARD_COUNT` 默认 `1`）、跨片 `/internal/deliver-signaling` 串行转发、非 0 片口令回源批量合并（`shareCodeLookupBatch.ts`）与 per-isolate 握手预算（`handshakeBudget.ts`），回源不可达时 fail-closed 返回 `503 + Retry-After`。
- **全局名额账本**：分片模式下由 shard 0 `signaling_session_slots` 做两阶段 `reserve / replace / release` 与 per-connection `release_token` 归属校验，避免每片独立计数或接管吞名额。
- **可观测性与告警**：`services/signaling/signalingTelemetry.ts` 输出 `signaling_metric {json}` 前缀日志（**禁止改为裸 JSON**，否则 Cloudflare Workers Logs 告警 SQL 的 `message` 列为空导致静默失效）；线上已配置 4 条阈值告警（会话冲突、绑定不可达、握手预算耗尽、跨片投递失败）。
- **屏幕共享韧性**：房号统一走 `/api/share-code`（24h TTL / 30min 续期）、信令耗尽进终态、后台标签页心跳豁免（`viewerHeartbeatPolicy.ts`）、16 Mbps 聚合上行预算（`bitratePolicy.ts`）。

### 未决演进项（按优先级）
1. **平滑扩容目录/租约（§2.5）**：当前默认单分片（`SIGNALING_SHARD_COUNT=1`）；调大 `>1` 并在线扩容前，需补齐跨片目录租约与片名 epoch，以及 `/internal/*` 内部调用认证。
2. **口令存储拆分与写热点（§2.3）**：口令读写与 `deleteExpiredShareCodes` 周期清理仍在 shard 0；流量增长后再拆独立 Registrar DO。
3. **观测与 SFU 演进（§3）**：补分享端 `availableOutgoingBitrate` 与聚合 relay 比例上报 → 抽象 `ScreenShareTransport`（mesh-only）→ 视真实容量瓶颈决定是否接入 SFU。
4. **结构债收口**：三大巨型组件（`Receiver.tsx`、`ScreenShare.tsx`、`Sender.tsx`）的状态机下沉与 `tsconfig.json` 开启 `noUncheckedIndexedAccess` 留作独立专项推进。
