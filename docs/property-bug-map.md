# 修复提交 → 属性测试映射

本文件回答一个问题：仓库历史上每一处「修复类」提交，今天有没有一条可执行的属性
测试能把它钉住？如果不能，是因为它不属于任何不变量（纯 UI/布局/文案、CI/工具链），
还是因为它属于逻辑不变量但目前仍无属性化落点？

生成范围：`git log --all --format='%h|%s'` 中匹配
`fix|bug|修复|repair|hotfix|patch|regress|correct` 的全部 **110** 条提交
（含 PR #23–#26 与 `--all` 才可达的 37 条 PR#23 分支提交）。分类图例：

- ✅ **已属性化**：有属性测试直接覆盖该修复的判定逻辑，且测试名可对应。
- ◐ **部分覆盖**：属性测试覆盖了同一模块的部分契约，但该 bug 的具体触发条件仍无
  直接断言。
- ✗ **逻辑但未属性化**：属于运行时逻辑，但不在本批不变量（`docs/invariants.md`
  第 1–7 条）范围内，没有纯判定函数或不在属性测试关注面。
- **N/A**：纯 UI/布局/动效/文案/可访问性，或文档/CI/工具链/合并容器，无法也无需
  属性化（原因逐行给出）。

属性测试文件与测试名以 `docs/invariants.md` 为准；下文简写为
`roomLifecycle`、`sessionProof`、`confirmedBytes`、`concurrency`、`sessionSeat`、
`rateLimit`、`chunking`、`shareCode`、`heartbeat`。

## A. 已属性化（✅）

| 提交 | 修复内容 | 落点 | 属性测试 |
| --- | --- | --- | --- |
| `7925286` | 关闭剩余 admission 竞态并补证明 | `services/signaling/sessionStore.ts`、`sessionBinding.ts` | `sessionProof`: concurrent registrations cannot roll a proof back; sequential rotations advance monotonically |
| `ef18e39` | 竞态下保持 proof 轮换与 admission 顺序正确 | `services/signaling/sessionStore.ts`、`registrationExecutor.ts`、`signalingRateLimitPolicy.ts` | `sessionProof`: concurrent registrations / sequential rotations；`concurrency`: seat limiter |
| `66cdeef` | proof 轮换自愈、注册顺序可测 | `services/signaling/sessionStore.ts`、`registrationPlan.ts`、`sessionAdmissionDelivery.ts` | `sessionProof`: concurrent registrations cannot roll a proof back；sequential rotations advance monotonically |
| `dc1cf91` | 关闭 review 发现的 admission 生命周期缺口 | `services/signaling/sessionBinding.ts`、`sessionStore.ts` | `sessionProof`: sequential rotations / static secret window |
| `9b2e383` | 让 DO 可测并关闭六个 review 缺口 | `sessionStore.ts`、`sessionSeat.ts`、`sessionBinding.ts` | `sessionProof`（3 条）、`concurrency`（seat/ledger）、`sessionSeat` |
| `fab2982` | 重建时携带 session proof、正确结束共享 | `services/screenshare` session proof 传递 | `sessionProof`: static secret window / sequential rotations |
| `c93ba9d` | 下发 session secret 并修正观看者计数 | 会话 secret 下发 | `sessionProof`: static secret window |
| `030a245` | 会话绑定在 shard 0 保持权威 | `services/signaling/sessionStore.ts` | `sessionProof`: concurrent registrations cannot roll a proof back |
| `65ad565` | 关闭配额 / share-code / 凭证缺口 | `sessionStore.ts`、`worker` | `concurrency`（seat/ledger）、`sessionProof`、`shareCode` |
| `9e2bd63` | 同 IP 接管时让席位数保持诚实 | `services/signaling/sessionStore.ts`、`sessionSeat.ts` | `sessionSeat`: takeover transfers the seat; `concurrency`: seat limiter interleaving |
| `434a896` | 每条连接独立 slot 与 release token | `services/signaling/sessionStore.ts` | `concurrency`: DO slot ledger never holds more live slots than the cap |
| `09dbb44` | 阻止输掉的接管删除赢家的配额 | `services/signaling/sessionStore.ts` | `concurrency`: DO slot ledger |
| `236489a` | 回收丢失接管 RPC 可能写入的 slot | `services/signaling/sessionStore.ts` | `concurrency`: DO slot ledger |
| `f07ab3a` | 接管只给自己客户端记配额 | `services/signaling/sessionStore.ts`、`sessionSeat.ts` | `concurrency`: signaling seat limiter |
| `ca72c85` | 新会话落定后才移交被替换 slot | `services/signaling/sessionStore.ts` | `sessionSeat`: takeover transfers the seat; `concurrency`: seat limiter |
| `2d81539` | 被拒接管不进入会话记账 | `services/signaling/sessionStore.ts` | `sessionSeat`: takeover transfers the seat |
| `16a6f9f` | 接管配额只释放一次 | `services/signaling/sessionStore.ts` | `concurrency`: seat limiter / DO slot ledger |
| `270d645` | 服务端签发 6 位 share code + 带前缀完整性续传 | share code 签发、resume offset | `shareCode`: code TTL；`confirmedBytes`: resume sums to exactly the file length |
| `956ac5c` | 断点续传使用持久化 offset | `services/receive/resumeCheckpoint.ts`、`committedReconnectResume.ts` | `confirmedBytes`: resuming from a clamped checkpoint |
| `69c0f15` | 流式续传处理 + 重构发送端分片 | `services/transfer/StreamingFileChunkReader.ts`、`services/send/routeHandshake.ts` | `chunking`: split → assemble byte identical；`confirmedBytes`: resume |
| `8c46756` | 单文件接收端最终化 | `Receiver` 最终化路径 | `confirmedBytes`: ACK union ≤ file length（已确认集合模型） |
| `2e0554b` | 修正进度重置 | `Sender` 进度统计 | `confirmedBytes`: sender credit gate keeps progress under 100% |
| `709714d` | CRC32 校验 + 静默自动修复 | `services/hashUtils.ts`、`types/index.ts` | `chunking`: split → assemble byte identical（重组成立的前提） |

## B. 部分覆盖（◐）

| 提交 | 修复内容 | 落点 | 现有属性覆盖到什么程度 / 缺什么 |
| --- | --- | --- | --- |
| `c0f7012` | 只有 owner token 能续期 slot 行 | `sessionStore.ts` `applySessionSlotReserve` | `concurrency` 覆盖 reserve/release 的活跃上限，**未**覆盖「错误 releaseToken 续期必须失败」这一分支 |
| `a5118af` | 不把共享出口限流误判为房间满 | rate limit + 错误归类 | `rateLimit` 覆盖窗口配额，**未**覆盖「限流 vs 房间满」的原因归类 |
| `971eaac` | 加固共享生命周期、ICE 恢复与限流 | `iceConfigGlobalRateLimit.ts`、`ScreenShare` | `rateLimit`: fixed window quota，**未**覆盖 ICE 恢复生命周期 |
| `bbe2866` | 冲突处理、viewer slot、传输安全续传 | viewer slot + resume | `confirmedBytes` 覆盖续传 offset 语义，**未**覆盖 viewer slot |
| `6299b37` | 传输指标与基于心跳的连接清理 | metrics + heartbeat | `heartbeat`: viewer heartbeat decision，**未**覆盖连接清理判定 |
| `2451e36` | share-code ownership 查询失败时不猜 | share code 查询 | `shareCode` 覆盖 code 生成/TTL，**未**覆盖 lookup 失败的所有权判定 |
| `8d0f5e8` | 状态行不再说谎 + watchdog 去抖 | 状态行 + watchdog | `heartbeat` 覆盖心跳判定，**未**覆盖 UI 状态行 |
| `f734012` (#26) | 审计整改：无障碍、首屏分包、Worker 加固、覆盖率门槛 | 多模块 | worker 加固与 admission 共享 `sessionProof`/`concurrency` 的部分契约；a11y/分包无属性 |
| `6bf8f3c` (#23) | 落地 37 条屏幕共享/房间提交（squash） | 见其内含提交（`--all` 可达） | 容器提交，不单列；内含提交按本表逐条归类 |
| `77e8330` | 跨分片 share-code 查询预算 | `handshakeBudget.ts` | `concurrency`/`rateLimit` 覆盖配额上限思想，**未**覆盖跨片批量查询预算 |

## C. 逻辑修复但无对应不变量（✗）

这些是真实运行时逻辑修复，但不属于第 1–7 条不变量，或落点是组件/网络策略，没有
可注入时钟或纯判定函数可供属性测试，故不硬凑。

| 提交 | 修复内容 | 落点 | 不属性化的原因 |
| --- | --- | --- | --- |
| `d5f76e6` | 房主未共享时观看者无法入房 | 观看者入房门控 | 依赖组件状态机，无纯判定函数 |
| `5e44f22` | 共享失败可见、退出即 revoke、传输保持在屏 | `ScreenShare.tsx`、`connectionGuidance.ts`、`constants/transfer.ts` | 依赖组件生命周期与真实会话，E2E 覆盖 |
| `488d55c` | 房间语音 + 房内接管流程（含 fix） | 房间语音 / 接管 UI | 交互流程，E2E 覆盖 |
| `fb31f94` | 房间聊天身份、终态回退加固 | 聊天身份 / 回退 | 依赖 React 状态 |
| `3d742d6` | 说出观看者连不上的真实原因 | viewer error policy | 原因归类分支多且依赖运行时错误对象 |
| `d94dcd0` | 先判 sharer offline 再判 room full | viewer 原因优先级 | 同上 |
| `92bede8` | 不重置重试预算、不泄漏采集 | retry budget / capture | 资源生命周期，属 E2E |
| `1bbab4e` | 观看者保持活链路、停止泄漏采集 | 同上 | 同上 |
| `83b2c16` | 告知第七个观看者房间已满 | viewer seat 上限 | screen-share viewer 席位，非信令席位 |
| `d706d17` | 每个观看者一条媒体连接、及时回收席位 | 媒体连接 | 依赖真实 RTCPeerConnection |
| `ec294bb` (#12) | 中继恢复卡住的传输 | `connectionPolicy.ts`、`committedReconnectPolicy.ts` | 连接降级策略，依赖真实网络时序 |
| `b1a3361` (#11) | 稳定 P2P 传输 | 连接策略 | 同上 |
| `5049d5c` | 尊重重连预算与终止信令状态 | 重连预算 | 同上 |
| `c5de259` | 停止跨网络无限重连 | 重连循环 | 同上 |
| `3d9692c` | happy-eyeballs 关闭/错误处理器 + 中继重试 | ICE 处理器 | 依赖真实 ICE 事件 |
| `2a2ad21` (#14) | 同等路由质量下保持 composite 路由权威 | `routeSelectionPolicy.ts` | 路由选择，无纯判定导出 |
| `3befd37` | wait 循环早退时 pendingSendPeersRef 泄漏 | `Sender` ref | React ref 生命周期 |
| `352d16d` | 跟踪 pending sends 防止错误状态迁移 | `Sender` 状态机 | 同上 |
| `02544f7` | epoch-based sendFileSequence 死锁 | `Sender` 取消逻辑 | 同上 |
| `46be959` | 多文件自动修复取消运行中的发送序列 | `Sender` | 同上 |
| `9f4b6a0` | 改进 hole punching / 移除旧 TURN 配置 | 网络 | 依赖真实 NAT |
| `c7771b4` | 批量功能更新及修复 | 多模块 | 提交信息不足以定位单一逻辑 |
| `d373c26` | 常见 Web 漏洞加固 | 安全 | 属安全审查，非不变量 |
| `0800b48` | 传输稳定性与 iOS 兼容 | 传输 | 平台相关 |
| `c8d7de7` | 私有 IP 探测逻辑 | 网络 | 依赖真实网卡 |
| `08a7b0d` | 每个 peer 的传输统计 | metrics | 统计展示 |
| `7892da5` | 重构传输以提升性能 | 传输 | 性能重构，无契约变化 |
| `6f0d01c` | 文件处理类型与 Web API 声明 | types | 类型声明 |
| `634a15c` | 房主优雅处理 peer 断开 | ChatRoom | React 状态 |
| `de652bd` | 替换 Google 默认 STUN | ICE 配置 | 配置常量 |
| `7ccf3d6` | 改进 ICE servers 并升级依赖 | ICE 配置 / 依赖 | 配置与依赖 |
| `b0ec0aa` | 降低调试日志噪声 | 日志 | 日志门控 |
| `a1cd000` | 记录 ICE 刷新失败而非吞掉 | 日志 | 同上 |
| `b42107e` | telemetry 行可被 Workers Logs 查询 | `signalingTelemetry.ts` | 日志格式，非不变量 |
| `7ec4c83` | 告知被拒观看者并标记失效 code | viewer 流程 | UI/流程 |
| `fa4c8cf` | 通用 `fix`（提交信息未给范围） | 待查 diff | 无描述，无法映射 |

## D. 纯 UI / 布局 / 动效 / 文案 / 可访问性（N/A）

| 提交 | 内容 | N/A 原因 |
| --- | --- | --- |
| `68e488a` (#25) | 顶部导航 Gooey Nav 液体动画 | 纯视觉动效 |
| `1d0052a` (#18) | 全站动效/图标/间距/状态打磨 | 纯视觉动效 |
| `f3b83a1` (#24) | 移动端共享卡去空白、底部抽屉、语音页布局 | 纯布局 |
| `bc1e980` | RoomActionBar JSDoc 与胶囊按钮同步 | 文档注释 |
| `b0853f8` | 开始共享按钮溢出、报错图标居中 | 纯 CSS 布局 |
| `0eb142d` | 停止共享按钮漂移、互动面板浮层 | 纯布局 |
| `871842a` | identity review + identity e2e | UI 审查，已有 E2E |
| `b519d81` | 浅色 UI、零观看者控件、崩溃回退 | 纯 UI |
| `c4dd595` | 观看端错误态不显示发送端按钮 | 纯 UI |
| `a62546c` | rewatch 流程与观看端结束确认 | 交互展示 |
| `7502787` | 带宽统计去掉 `as any` | 类型清理 |
| `72a4ad2` | 终态横幅作为唯一错误出口 | 展示层去重 |
| `3d58bca` | 停止重复播报终态错误 | 可访问性播报 |
| `e704ba2` | 终态卡片控件移出 live region | 可访问性 |
| `34d9dfd` | 倒计时移出 live region | 可访问性 |
| `a01ab7c` | 告诉观看者实际发生了什么 | 纯 UI 错误文案 |
| `eb46db2` | 说出拒绝观看者的具体配额 | 文案 |
| `ecd8790` | 观看者连接失败不再黑屏 | 纯 UI 错误态 |
| `27981cc` | 共享/传输界面重做、设备型号探测 | UI + 启发式探测 |
| `4863611` | 3D 翻转面板、tab 滑块层叠、PWA 状态栏 | 纯 UI |
| `dfaa5c5` | ChatRoom 用 ref 避免 host 状态闭包 | React 渲染细节 |
| `d916b45` | AeroDrop AI 的 PWA 与 UI | 纯 UI |

## E. 文档 / CI / 工具链 / 合并容器（N/A）

| 提交 | 内容 | N/A 原因 |
| --- | --- | --- |
| `04cd9bf` `140713b` `14f934e` `3a4441b` `b4adb71` `e83a229` `ce63e49` | 各轮 review 记录、修正过期数字 | 文档 |
| `097d1be` `edec5fc` `89f045e` `973c1c7` | 覆盖率门禁解析、Node 22、allowlist 预算 | CI/工具链 |
| `687e53d` | 测试收集 `.test.tsx`、对齐 proof grace 文档 | 工具链 / 文档 |
| `9a94aa5` | worktree 内 node 测试运行器稳定化 | 工具链 |
| `065ad34` `4f1f503` `783f69a` `59d04d3` `e547028` | 各 PR 合并提交 | 容器 |
| `3ccb158` | iOS 屏幕共享观看兼容 | 平台兼容 |

> 注：`3ccb158`、`d373c26`（安全加固，见 C 区）已分别归类；上表仅为索引，避免
> 重复计数时以 A–C 的分类为准。

## F. 仍然存在的缺口（不硬凑的部分）

1. **真实 Durable Object 并发**：第 1/3/7 条的并发证明都建立在「单条同步临界区」
   或受控调度器上，未在真实 DO 的并发 `fetch` 与旧 socket 关闭时序下验证。
2. **完整注册链路**：`sessionProof` 直接驱动 `planSessionAdmission` /
   `commitSessionBindingRotation` / `shouldAcceptSessionAdmission`，未起
   `SignalingHub` + WS 走 HTTP→WS 全链路。
3. **房间广播**：生产没有单一房间广播状态机，第 2 条是测试内参考模型；若未来抽出
   真实状态机，应替换模型。
4. **连接/中继策略**（`ec294bb`、`b1a3361`、`c5de259`、`5049d5c`、`3d9692c`、
   `2a2ad21`）：依赖真实网络与 ICE 事件，当前由 E2E/手工验证覆盖，未属性化。
5. **发送端 React 状态机**（`352d16d`、`3befd37`、`02544f7`、`46be959`）：竞态
   在组件生命周期里，无纯判定函数可注入。
6. **viewer 席位 / 媒体连接**（`d706d17`、`83b2c16`）：依赖真实
   `RTCPeerConnection`，属 E2E。

本清单的判据是「有可执行属性断言」而非「有测试」：E2E 能复现的 bug 若没有属性
测试，仍记为 ✗/◐，不冒充已证明。