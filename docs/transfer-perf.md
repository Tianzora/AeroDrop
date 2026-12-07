# AeroDrop 传输吞吐与感知延迟

基线：`origin/main = 68e488a`。本文所有数字来自本机可复跑基准，不是线上生产测量。

## 结论摘要

- **×100 不可达**。应用管线在高 RTT 链路可得 **1.84–2.21×**（100/50/20 ms RTT），本机真实浏览器回环 **1.16–1.21×**；限速链路（1/10/50 Mbps）**≈1.0×**，因为已经贴着线速。首字节延迟**没有实质下降**，高 RTT 下反而多 1–6 ms（噪声级）。
- 唯一落地优化是接收信用窗口 `2 MiB → 4 MiB`，未改协议、未改帧格式。它把单程 RTT 内可连续发送的字节数翻倍，因此收益集中在高 RTT；窗口已经等于 `MAX_PENDING_WRITE_BYTES`，继续加会触碰接收端内存上限，需要协议/内存权衡，故未做。
- 真实浏览器 32 MiB 传输全程 **0 个 >50 ms 长任务**，rAF 最差间隔 33–50 ms（仅一次 50.1 ms），说明主线程不是当前的吞吐瓶颈；瓶颈在真实浏览器/网络栈这一段，本文的 Node 模拟测不到。
- 热路径**没有** JSON、base64 或压缩：数据块从头到尾是二进制 `ArrayBuffer`/`Uint8Array`。因此“base64/压缩占比”在本项目为 0，二次压缩问题不存在。

## 测量边界

`scripts/bench/transfer-throughput.mjs` 直接 import 生产模块：

`services/send/sendFileSequence.ts` → `services/send/receiveCredit.ts` → 模拟 FIFO 链路（可配 RTT/带宽）→ `services/receive/streamingWriter.ts` → `services/crc32WorkerClient.ts`。

**测的是应用管线**：分片读取、信用/背压循环、接收端重组、CRC、写批处理。
**不测**：真实 SCTP/DataChannel、DTLS-SRTP 加密、磁盘 I/O、浏览器调度、Cloudflare Worker/信令。所以这些数字是应用管线上限，不是某条真实网络的承诺。

口径与噪声：

- 吞吐单位是 **MB/s（1 MB = 1,000,000 B）**；JSON 字段名 `mbps` 沿用脚本历史命名，实际是 MB/s。
- 默认载荷 16 MiB；`--quick` 用 4 MiB，只适合冒烟，不适合对比。
- 每组 `--repeat=3` 取中位数，同时记录 min–max。本机回环受 CPU/GC/tsx 启动影响，组间波动可达 ±20–50%；跨轮绝对值不可直接拼表，A/B 对比只采相邻同机运行。
- `cpu ms/MB` 来自 `process.cpuUsage()`，含 GC 噪声，只用于排序，不作为精确承诺。

## 基线与优化后

### 应用管线（Node 模拟链路，16 MiB）

基线 = 2 MiB 信用窗口；优化后 = 4 MiB。中位数（区间）。

| 场景 | 基线 MB/s | 基线首字节 | 基线 CPU ms/MB | 4 MiB MB/s | 4 MiB 首字节 | 4 MiB CPU ms/MB |
|---|---|---|---|---|---|---|
| 回环（0 RTT，LAN 分片） | 95.69 (94.94–102.62) | 26.1 ms (18.2–37.1) | 5.6–10.3 | 168.71 (143.34–190.54) | 15.0 ms (11.5–25.1) | 5.5–10.3 |
| 20 ms RTT，无带宽上限 | 55.97 (54.39–58.04) | 26.6 ms (18.2–28.0) | 0.95 | 86.32 (80.18–86.47) | 27.6 ms (27.4–27.8) | 13.9 |
| 50 ms RTT，无带宽上限 | 28.13 (26.09–28.88) | 39.9 ms (38.1–40.2) | 16.7 | 55.56 (50.36–55.73) | 43.8 ms (42.9–45.0) | 12.1 |
| 100 ms RTT，无带宽上限 | 16.69 (16.51–16.73) | 56.8 ms (56.4–70.9) | 11.1 | 30.87 (30.02–33.48) | 59.0 ms (58.4–70.2) | 13.1 |

相邻同机 A/B（2 MiB → 4 MiB）：

| 场景 | 2 MiB MB/s | 4 MiB MB/s | 倍数 | 首字节 2→4 MiB |
|---|---|---|---|---|
| 回环 | 95.69 | 144.69 | 1.51× | 26.1 → 17.5 ms |
| 20 ms RTT | 45.14 | 99.81 | 2.21× | 23.5 → 24.2 ms |
| 50 ms RTT | 27.55 | 54.70 | 1.99× | 37.3 → 43.7 ms |
| 100 ms RTT | 16.61 | 30.54 | 1.84× | 68.7 → 71.1 ms |

说明：

- 高 RTT 的收益来自窗口中继：2 MiB 窗口在 100 ms RTT 下等效上限约 21 MB/s，4 MiB 约 42 MB/s，实测分别吃到 80%/74%。
- 回环没有 RTT 放大，收益来自更少的“窗口耗尽—等 ACK”停顿，受 CPU 上限约束，波动大。
- 首字节只取决于“首个分片读+发”的单程延迟，窗口大小不影响它。高 RTT 下 +1–6 ms 属于噪声，不应宣称改善。
- 跨轮绝对值有漂移：同一 100 ms、4 MiB 配置在不同轮次见过 24.98–30.87 MB/s。倍数结论对 2 MiB 仍稳健，但不要把单个小数当常量。

### 限速链路（4 MiB 窗口）

| 链路 | RTT | 基线 2 MiB | 优化后 4 MiB | 线速占比 | 首字节（4 MiB） |
|---|---|---|---|---|---|
| 1 Mbps | 20/50/100 ms | 0.12 MB/s | 0.1247 / 0.1245 / 0.1241 | 99.0–99.7% | 538–579 ms |
| 10 Mbps | 20/50/100 ms | 1.20–1.24 MB/s | 1.233 / 1.235 / 1.207 | 96.6–98.8% | 74–107 ms |
| 50 Mbps | 20/50/100 ms | 5.74–6.17 MB/s | 6.03 / 5.89 / 5.73 | 91.7–96.5% | 40–74 ms |

限速场景已经是链路瓶颈，窗口翻倍不改变吞吐（差异在噪声内），这也反证：优化只对“窗口 < 带宽时延积”的链路有效。

### 真实浏览器（32 MiB，真实 Worker，LAN host→host）

Playwright Chromium 双页面，真实 Worker 信令，`scripts/bench/ui-longtasks.mjs`：

| 窗口 | 3 次 wall | MB/s（中位） | sender 长任务 | receiver 长任务 | sender 最差 rAF | >50 ms 间隔 |
|---|---|---|---|---|---|---|
| 2 MiB | 6997 / 7520 / 6880 ms | 4.80 | 0 | 0 | 33.3–50.0 ms | 0 |
| 4 MiB | 5689 / 6036 / 6092 ms | 5.56 | 0 | 0 | 33.4–50.1 ms | 1 次（50.1 ms） |
| 4 MiB（记录 route） | 8662 / 4941 / 6136 ms | 5.47 | 0 | 0 | 33.3–50.0 ms | 0 |

全部 `integrity=true`。中位提升 **1.16×**，最好一次对最好一次约 1.21×。浏览器真实路径吞吐远低于 Node 回环（4.8–5.9 vs 95–169 MB/s），差额在真实 SCTP/页面/文件读取等本文未覆盖的层，不能用本基准解释。

### 微基准（64 MiB，单次隔离运行）

| 操作 | wall | CPU |
|---|---|---|
| 接收端 1 MiB 批拷贝（`flushBatch`） | 15.1 ms | 0.238 ms/MB |
| CRC32 同步路径（Node 无 `window`，走纯 JS 主线程） | 129.3 ms | 2.325 ms/MB |
| CRC32 worker 路径的主线程拷贝+2 MiB 合并 | 48.4 ms | 1.386 ms/MB |

另一次受干扰运行得到 1.624 / 2.325 / 0.939 ms/MB，说明前两项对 GC/调度敏感。可稳定复现的排序是：**同步 CRC 最贵（≈2.3 ms/MB），worker 拷贝次之（≈0.9–1.6），批拷贝最低（≈0.24–1.6）**。浏览器已经把 CRC 放到 worker，主线程只剩拷贝；因此 CRC 不是当前主线程瓶颈，但仍是总 CPU 成本的一环。

## 理论上限推导

### 窗口 / RTT

稳态吞吐的物理上界：

```
吞吐 ≤ 在途字节 / RTT ≈ 信用窗口 / RTT
```

| 窗口 | RTT | 上界 | 实测 | 占比 |
|---|---|---|---|---|
| 2 MiB | 20 ms | 104.9 MB/s | 56.0 | 53% |
| 2 MiB | 50 ms | 41.9 MB/s | 28.1 | 67% |
| 2 MiB | 100 ms | 21.0 MB/s | 16.7 | 80% |
| 4 MiB | 20 ms | 209.7 MB/s | 86.3 | 41% |
| 4 MiB | 50 ms | 83.9 MB/s | 55.6 | 66% |
| 4 MiB | 100 ms | 41.9 MB/s | 30.9 | 74% |

结论：低 RTT 已经转为 CPU/管线瓶颈；高 RTT 仍有 26–34% 的窗口利用缺口，但继续加窗口会超过 `MAX_PENDING_WRITE_BYTES`（4 MiB）并增加接收端内存，属于协议/内存取舍，不在“不改协议”范围。

### 其他硬上界

- **SCTP 单消息**约 256 KiB 硬上限；当前 LAN 128 KiB、WAN/RELAY 64 KiB 分片留有安全余量。分片不是吞吐上界，但每消息固定开销会随分片变小而放大。
- **DTLS-SRTP 加密**与真实 SCTP 拥塞控制不在本基准内；它们会降低真实链路的可得吞吐，且无法靠应用层分片消除。
- **主线程**：真实浏览器 32 MiB 传输 0 个 >50 ms 长任务，说明 UI 调度不是瓶颈；但 Node 回环 95–169 MB/s 与浏览器 4.8–5.9 MB/s 的差距表明真实路径还有本基准测不到的损耗。
- **base64/JSON/压缩**：数据热路径不存在这些转换（`components/Receiver.tsx:722` 的 JSON 只用于 localStorage 剪枝），占比 0，不是瓶颈。

### ×100 判定

以高 RTT 基线 16.7 MB/s 为参照，×100 需要 **1670 MB/s ≈ 13.4 Gbps** 的应用层吞吐。按 100 ms RTT 计算，需要约 **167 MB 在途数据**（当前 4 MiB 的 40 倍），远超 SCTP/浏览器缓冲与内存预算；同时还需要一条 13.4 Gbps 且低损耗的真实路径。仅靠修窗口、拷贝或 ACK 频率不可能达到；改协议、并行多通道、专用传输栈也不保证，且超出“不破坏在线会话兼容”的边界。**因此不承诺 100×。**

真实可得区间（本次证据）：

- 高 RTT 应用管线：**1.84–2.21×**
- 本机真实浏览器回环：**1.16–1.21×**
- 限速链路：**≈1.0×**（已贴线速）

## 瓶颈排行榜（按证据）

| # | 项目 | 证据 | 预计收益 | 状态 |
|---|---|---|---|---|
| 1 | 接收信用窗口 2 MiB < 高 RTT 带宽时延积 | 100 ms：16.6→30.5；50 ms：27.6→54.7；20 ms：45.1→99.8 MB/s | 高 RTT 1.8–2.2× | **已落地 4 MiB** |
| 2 | 真实链路带宽/RTT | 1/10/50 Mbps 达线速 92–99.7%；浏览器仅 4.8–5.9 MB/s | 应用层无可得收益 | 环境上界，未改 |
| 3 | 接收端批拷贝 `combined.set` | 0.24–1.6 ms/MB；64 MiB 批合并 wall 15–88 ms | 低（<5%，GC 噪声内） | 未改 |
| 4 | CRC 主线程拷贝/合并 | worker 路径 0.94–1.64 ms/MB；同步回退 2.3 ms/MB | 中低；低 RTT 下可达 10–20% CPU | 未改（免拷贝有 detach 风险） |
| 5 | 每块 4 次串行 await | `sendFileSequence.ts:250,257,278,291` 每块 `drain→credit→read→send` | 高 RTT 下被窗口掩盖；要变成批流水才可能再吃满 BDP | 未改（协议/顺序敏感） |
| 6 | ACK 1 MiB 粒度 | 256 KiB flush 对比 1 MiB：30.13 vs 24.98 MB/s，但同配置历史中位 30.87，差异落在 ±20% 噪声内 | 无可证收益 | 未改 |
| 7 | `adaptiveFlow` 忽略 metrics | `services/transfer/adaptiveFlow.ts:50-52`，`_metrics` 未使用 | 当前 0；只是死参数 | 未改（不属于吞吐热路径） |

补充核查：

- `ordered: true`、`binaryType='arraybuffer'`（`services/peerRuntime.ts:1515,694`）；未设置 `maxRetransmits`，即可靠有序通道。对文件传输这是正确取舍，改成不可靠会破坏完整性，不做。
- 背压主要靠信用窗口与 `waitForDataChannelDrain`；Node 模拟没有真实 `bufferedAmount`，HWM/`bufferedAmountLowThreshold` 的收益在本环境**无法验证**，未改。
- ACK 由 `WRITE_BATCH_BYTES` 触发并有 50 ms 兜底（`components/Receiver.tsx:1317,1326`），降低频率的理论收益被窗口/RTT 掩盖。
- 压缩不在热路径，无级别/二次压缩问题；若未来给已压缩文件加压缩，应先测 CPU 占比再谈。

## 已落地优化

`constants/transfer.ts:12-13`：`RECEIVE_WINDOW_BYTES` 2 MiB → 4 MiB，并注明窗口上限等于 `MAX_PENDING_WRITE_BYTES`。

安全性：

- `services/send/receiveCredit.ts:43-44` 本来就把 `MAX_PENDING_WRITE_BYTES`（4 MiB）作为窗口硬上限，4 MiB 仍在合法范围内，**不改协议、不改帧格式**。
- `services/protocol.ts:25-27` 对 `receiveWindowBytes` 只要求正数，旧客户端收到 4 MiB 不会拒绝；发送端按接收端广播的窗口工作（`components/Receiver.tsx:1303,1628,3116,3134`）。
- 新增单测 `services/send/receiveCredit.test.ts`：断言窗口等于 `MAX_PENDING_WRITE_BYTES`，且 `window + 1` 抛错，防止未来越界。
- hash/CRC 校验在所有基准与浏览器运行中保持 `integrity=true`。

## 体验流畅度

32 MiB 真实浏览器传输（3 次 × 2 窗口 + 3 次 route 记录）：

- sender/receiver **长任务（>50 ms）均为 0**。
- rAF 最差间隔 33.3–50.1 ms；唯一一次 50.1 ms 出现在 4 MiB sender，属于阈值边缘，Long Tasks API 仍记为 0。
- 优化前后流畅度没有可测差异（0 → 0）；本次没有做任何视觉/交互改动，也没有增加重渲染或唤醒。

结论：当前传输期间主线程没有被长任务卡住，UI 流畅度不是瓶颈；若要继续提升“感知流畅度”，应减少传输期间的无效 React 重渲染与计时器唤醒，而不是改视觉。本次未发现需要立即修的热点，故未改 UI。

## 未做项与原因

- **继续加窗口**（>4 MiB）：受 `MAX_PENDING_WRITE_BYTES` 与接收端内存约束，属于协议/内存取舍。
- **发送循环按信用批量发多块**：会改变顺序与在途语义，收益依赖真实链路，Node 模拟测不出；风险高于收益。
- **CRC 视图免拷贝**：`ArrayBuffer` 可能被 detach/复用，正确性风险高，需专门设计与验证。
- **`streamingWriter` 分段写省一次 memcpy**：需同步改 `streamingWriter.test.ts` 的 `write:4` 断言，收益仅 ~0.24 ms/MB 量级。
- **上调 DataChannel HWM**：Node 模拟无真实 `bufferedAmount`，无法验证；不在“不改协议”的安全范围内盲调。
- **×100 级并行/多通道/新传输栈**：物理上界与兼容边界都不支持，超范围。

## 复跑

```powershell
# 冒烟（4 MiB，不是对比基线）
npm run bench:throughput -- --quick

# 当前配置（4 MiB 窗口）
npm run bench:throughput -- --repeat=3 --json=.perf/after.json

# 复现 2 MiB 基线
npm run bench:throughput -- --window-bytes=2097152 --repeat=3 --json=.perf/before.json

# 只跑无带宽上限的 RTT 场景
npm run bench:throughput -- --only=unbounded --repeat=3

# 微基准
npm run bench:throughput -- --micro

# 真实浏览器（先起 Worker preview，本项目用 8788 避开被占用的 8787）
npm run build
npm run dev:worker -- --port 8788
node scripts/bench/ui-longtasks.mjs --base-url=http://127.0.0.1:8788 --bytes=33554432 --runs=3 --json=.perf/ui.json
```

旋钮：`--window-bytes`、`--flush-bytes`、`--only`、`--repeat`、`--micro`、`--json`、`--loopback-size`、`--link-size`。默认窗口读取 `TRANSFER_CONFIG.RECEIVE_WINDOW_BYTES`，所以改常量后基准自动跟随。
