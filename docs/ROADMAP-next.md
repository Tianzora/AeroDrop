# AeroDrop 下一阶段路线图

更新时间：2026-11-27
基线：`main` @ `862ca84`（工作区仅剩本地未跟踪产物；UI 优化尚未开始）
现状评分：架构 8.5 / 实现 7.8，综合约 8.1

## 执行规则

- 一次只做一个阶段；完成、验证、汇报后停下，等确认再进入下一阶段。
- 新阶段开始前先读本文件与 `AGENTS.md`，并检查基线是否已变化。
- 不新增依赖，不改 `package.json` / lockfile，除非先说明理由并得到确认。
- 不在 `docs/` 以外新增说明性文件；`docs/` 不入 Git。
- 不 commit / push，除非用户明确要求。
- 每阶段结束在本文对应标题下追加一行 `状态: 完成 (commit/日期)` 或 `状态: 阻塞 (原因)`。

## 阶段 1：屏幕共享链接的身份绑定（安全）

状态: 完成 (85be089, 2026-11-12)

**问题**
`?view=<peerId>` 只是把分享者的随机 peerId 放进链接。`SignalingHub` 允许同一 peerId 的新连接覆盖旧会话（`src/worker.ts:1080-1125`，重连依赖它）。知道 peerId 的人可以注册同一 id，把分享者顶掉，导致观众全部断流。

**目标**
同一 peerId 的会话替换必须持有创建该会话时的密钥；没有密钥的替换被拒绝，且客户端不进入重连循环。

**设计**
1. `types/`：信令注册载荷增加可选 `sessionSecretHash?: string`（小写 hex，64 字符）。
2. 新增纯函数模块 `services/signaling/sessionBinding.ts`：
   - `isValidSessionSecretHash(value: unknown): value is string`
   - `shouldAcceptSessionReplacement({ existingSecretHash, incomingSecretHash }): 'allow' | 'reject'`
     - `existingSecretHash == null` → `allow`（文件传输等旧路径不受影响）
     - 两者都有且相等 → `allow`（正常重连）
     - 其余 → `reject`
   - 比较使用常量时间实现，避免把 hash 比较变成侧信道。
3. `services/peerRuntime.ts`：
   - 初始化选项增加 `sessionSecretHash?: string`，注册信封带上它。
   - 收到终态 `session-conflict` 时不重连（归入 `rejected` 状态），交给上层提示。
4. `src/worker.ts`（SignalingHub）：
   - `SessionAttachment` 保存 `sessionSecretHash`（没有就不写）。
   - 注册时若 peerId 已存在，调用 `shouldAcceptSessionReplacement`；`reject` 发送 `{ type: 'error', code: 'session-conflict' }` 后关闭连接。
5. `components/ScreenShare.tsx`：
   - 分享开始时用 `crypto.getRandomValues` 生成 32 字节随机密钥，SHA-256 后作为 `sessionSecretHash` 传给 `loadPeerRuntime`。
   - 密钥只保存在本次分享的 ref/内存中；分享结束清空。观众端与文件传输路径不传该字段。

**验收**
- 新增 `services/signaling/sessionBinding.test.ts`，覆盖 null / 相同 / 不同 / 大小写 / 非法输入。
- `services/peerRuntime.test.ts` 增加断言：提供 hash 时注册信封含该字段；`session-conflict` 不触发重连。
- 手工验证：同一 peerId 用错误 hash 注册被拒；用正确 hash 可替换；文件传输两端行为不变。
- `npm run typecheck`、`npm run test:all`、`npm run test:e2e`、`npm run test:e2e:product-transfer`、`npm run build` 全绿。

**风险**
- 重连必须复用同一个 hash（不能每次重连重新生成），否则自己会被拒绝。
- 不要让 `session-conflict` 落入通用错误重试路径，否则会出现客户端互踢。

## 阶段 2：屏幕共享 E2E（验证安全网）

状态: 完成 (c93ba9d, 2026-11-12)

**目标**
在改任何屏幕共享结构之前，先有可重复的自动化验证。

**做法**
- 新增 `e2e/screenshare.spec.ts`，Chromium 启动参数使用 fake display capture：
  `--use-fake-ui-for-media-stream`、`--auto-select-desktop-capture-source=Entire screen`、`--use-fake-device-for-media-stream`。
- 流程：分享端开始共享 → 观众打开 `?view=` 链接 → 断言 `video` 有实际帧（`getVideoPlaybackQuality().totalVideoFrames` 增长 或 `currentTime` 前进）→ 观众关闭后分享端 active viewer 归零。
- 若 CI/headless 下 `getDisplayMedia` 不可用：用 `test.skip` + 环境变量开关，并在文件头注明本地运行方式，不允许静默跳过。

**验收**
- 本地连续跑 3 次通过；`npm run test:e2e` 全绿；无新增 flaky。
- 在 `AGENTS.md` 命令段补充该用例的运行方式（如果它需要额外 flag）。

## 阶段 3：Sender 会话编排抽离（可维护性）

状态: 完成 (5f40949, 2026-11-12)

**目标**
把 `components/Sender.tsx` 里的分享会话生命周期搬到 `services/send/senderSession.ts`，组件只保留渲染与事件绑定。

**范围（只搬生命周期，不搬传输循环）**
- 口令登记/续期/延迟注销/resume、有效期计时、ICE 刷新计时、pagehide/pageshow/visibilitychange 处理、PeerRuntime 创建与销毁。
- 通过回调注入 `onNotification`、`onStateChange`、`onShareCode`，服务层不 import React。

**验收**
- `Sender.tsx` 至少减少 300 行；新增服务有单元测试（fake timers 覆盖续期、到期、暂停恢复）。
- 行为不变：现有 E2E 与 product-transfer 全绿；手工验证分享、切后台返回、到期继续传输。
- `npm run typecheck`、`npm run test:all`、`npm run test:e2e`、`npm run build` 全绿。

**风险**
- 这是纯重构，必须先有阶段 2 的屏幕共享 E2E 和现有传输 E2E 兜底；任何行为变化都回退。

## 阶段 4：规模化设计（只出设计，不写实现）

状态: 完成 (5f40949, docs/design-scale-out.md, 2026-11-13)

**目标**
回答“>6 人屏幕共享、多房间并发”怎么办，不再继续优化 mesh。

**产出**
`docs/design-scale-out.md`，包含：
- SFU 适配层接口：mesh（现有）与 SFU（Cloudflare Calls / LiveKit）如何共存，何时切换。
- DO 分片：按房间/口令哈希拆 `SignalingHub`，限流与信令解耦；迁移与兼容策略。
- TURN 成本模型：mesh 与 SFU 的 egress 对比、配额、限流。
- 明确不做的项与原因。

**验收**
- 设计文档包含现状证据（文件/行号）、两套方案的取舍、分阶段落地顺序、回滚方式。
- 不改业务代码。

## 环境注意事项

- `npm run test:e2e:product-transfer` 前确认 8787 没有残留 server。旧 `workerd` 进程会让 preview 落到 8788，而测试仍打 8787，表现为“代码明明改了但测试跑的是旧逻辑”。检查并清理：
  `netstat -ano | grep 8787`、`Get-CimInstance Win32_Process | Where-Object CommandLine -match 'wrangler|workerd'`。
- E2E 前如需 preview：`npm run preview:e2e`（:3401），跑完 kill 对应 job。
- 产品 E2E 的分享接口有同源守卫，直接 `fetch` 时必须带 `Origin` 头。

## 阶段 5：95 分加固（可测性、屏幕共享产品化、工程流水线）

目标：把安全/产品/工程三项评审从 87/82/66 推到 95。范围由用户确认：允许架构级改动，但不买付费服务、不新增依赖、不改 `package.json`。

- 安全/可测性：DO 的 SQL 状态机、准入顺序、席位、请求上下文下沉到 `services/signaling/`；修 6 条评审缺陷（静态摘要永不过期、proof 落库早于投递、接管先释放后领取、限流满表淘汰放行、XFF 回退、口令未知码无全局预算）。
- 产品：屏幕共享信令失败进终态（不再假 LIVE）、心跳豁免后台节流、16 Mbps 聚合上行预算、房号改走 `/api/share-code` 登记、错误文案归口。
- 工程：加 GitHub Actions CI；组件测试 327s → 1.13s；`Sender.tsx` 1981 → 1637 行；加「信令 4010 进终态」E2E。
- 验收：五条命令全绿；三项只读复评均 ≥ 95；生产部署后跑 product E2E 与真实信令验证。

状态: 完成 (每阶段已提交，待统一推送；2026-11-13)

## 阶段 6：第二轮复评后的补齐（2026-11-13）

对应 `docs/design-scale-out.md` §8.4：commit 自愈、分片回源 fail-closed、并发双开守卫、注册编排 plan、屏幕共享失败路径与 E2E、真实 SQLite 契约测试、CI 覆盖率守卫与浏览器侧 E2E。

CI 覆盖范围（**当时（阶段 6）的结构**）：`verify`（typecheck + 单测 + 两个 scope 的覆盖率分母守卫 + build）、`e2e`（chromium，只跑 sender-sharing / receiver-recovery）、`e2e-product`（真实 `wrangler dev` + workerd，跑 product-transfer 3 条与 screenshare 9 条）。后续变化：阶段 10 起组件门禁拆成独立的 `coverage-components` job（不进 `verify`），screenshare 用例增至 10 条——当前结构见 `.github/workflows/ci.yml`。局限：CI 只在 push/PR 上跑，**不拦 Cloudflare Git 集成的部署**——推 main 仍会直接构建发布，CI 红不阻止上线，除非在 GitHub 分支保护里把这几个 job 设为必需检查。
状态: 完成 (第二轮复评补齐：安全 3 条 / 产品 6 条 / 工程 SQLite 契约 + 覆盖率门槛 + CI E2E, 2026-11-13)

## 阶段 7：第三轮复评（95 分循环）后的收口（2026-11-14）

对应 `docs/design-scale-out.md` §8.5–§8.9。多轮只读复评（安全/产品/工程各三轮）发现的缺口逐轮收口：
名额账本的归属与 fail-closed（三态 reserve、条件释放、孤儿回收）、口令重登记的原子性（先插后删）、
WS 凭证移出 URL query（`Sec-WebSocket-Protocol`）、读路径不再写库、offer 限流配额与
`retryAfterMs`/`limit` 端到端、观众侧限流/满员/死链三种终态的归因、
组件覆盖率分母守卫（路径匹配 + 同名遮蔽 + self-test）、真实 `wrangler dev` 的 `e2e-product` job。

状态: 完成 (第三轮复评 must-fix 全部收口；复评待跑, 2026-11-14)

## 阶段 8：第九轮复评后的收口（2026-11-14）

对应 `docs/design-scale-out.md` §8.11。三项复评（安全 86 / 产品 92 / 工程 85）的 must-fix 逐条收口：

- 安全：名额归属从 `clientKey`（出口 IP，同一 NAT 下会撞车）改为每连接唯一的 `release_token`，接管走 `replaces` 让出旧行，并发接管后只留一条活名额。
- 产品：分享端重建窗口不再被判死链（3s 有限重试 + 语气诚实的终态文案）、重开共享前释放旧采集、观看中信令错误不再落不可关闭红条、429 冷却不可被「关闭」按钮绕过。
- 工程：组件覆盖率门槛改为只按 scope 内行判定、`sessionCoordinator` 移出白名单并补 18 条单测、信令基址惰性化让组件可在 Node import、E2E 失败留 trace/screenshot 并在 CI 上传、CI 下采集探测失败必须红、删掉 product-transfer 里 inert 的 TURN 注入。

状态: 完成 (第九轮复评 must-fix 全部收口；门禁全绿，待推送与复评, 2026-11-14)

## 阶段 9：第十轮复评后的收口（2026-11-14）

对应 `docs/design-scale-out.md` §8.12。三项复评（安全 90 / 产品 82 / 工程 90）的 must-fix 逐条收口：

- 安全：接管路径的孤儿名额回收无条件化（旧 `if (!isTakeover)` 是照抄「接管复用旧 slotId」的旧假设），并把两条空断言改成真的（`replaces` 指向真实存在但 token 不符的行；release 去掉 token 条件必须红）。
- 产品：观众侧「有限重试」预算不再被自动重试清零（此前永远停在「正在连接」，每 3s 一轮注册+offer），冷却到期归零、live region、三处裸 `track.stop()` 统一走 `releaseCapturedStream`。
- 工程：白名单机械上限（条目数 + 被排除行数占比）、两条空的自测 fixture 改成真断言、白名单理由改真话、`e2e`/`e2e-product` 依赖 `verify` 且组件门禁独立成 job。

状态: 完成 (第十轮复评 must-fix 全部收口；门禁全绿，待推送与复评, 2026-11-14)

## 阶段 10：第十一轮复评后的收口（2026-11-14）

对应 `docs/design-scale-out.md` §8.13。三项复评（安全 91 / 产品 91 / 工程 91）的 must-fix 逐条收口：

- 安全：`replaces` 抵扣必须校验被顶替行属于同一出口（否则 12 会话上限变 13）；三处仍在描述「接管复用旧 slotId」的注释与 §8.11 过渡段落显式作废。
- 产品：分享终态卡的倒计时移出 `role="alert"` 子树（此前 1Hz 让读屏每秒重播整卡）；`xxxRetrySeconds` 用 `typeof === 'number'`；「取消连接」移出 live region、观众倒计时按 10 秒一档进 polite live region；E2E 里恒真的「连接超时」断言改成真实文案族。
- 工程：白名单纯的 `totalLines === 0` 静默失效修掉、范围外白名单条目变成失败项、`knownPaths` 存在性检查用真实路径铆钉、文档与 CI 注释的实测数字全部重写。
- 门禁实测：typecheck 0；services 711 / components 46 / scripts 14；两个 scope 覆盖率守卫 OK（services 118 文件 91.27/83.83/84.69，components 13 文件 65.24/69.95/42.86，预算 75.49% ≤ 80%）；e2e 9 passed；product-transfer 13 passed；build 715.80 kB。

状态: 完成 (第十一轮复评 must-fix 全部收口；门禁全绿，待推送与复评, 2026-11-14)
## 阶段 11：第十二轮复评后的收口（2026-11-14）

对应 `docs/design-scale-out.md` §8.14。三项复评（安全 93 / 产品 89 / 工程 92）的 must-fix 逐条收口：

- 安全：为「每连接自铸 `slotReleaseToken`」补上能变红的断言（并发接管用例收集三次 reserve 的 token 与 slotId，两两不同；把 `crypto.randomUUID()` 换常量必须红）；`applySessionSlotReserve` 命中已存在 slotId 时改为「token 相同才续期、不同一律拒绝」，不再改写归属与 client_key，docblock 同步改真话。
- 产品：分享终态卡拆成「普通容器 + 只包文字的 alert + 控件行在外」，倒计时通过 `aria-describedby` 关联；回归测试换掉按属性位置切片的假绿写法（原实现里 `\b` 被写坏成 0x08 退格字节，深度恒 0）。
- 工程：screenshare 用例数 9 → 10（CI 注释、覆盖率守卫理由、ROADMAP 阶段 6 明标当时态）；设计文档历史数字逐处标成快照并指向 §8.14；第 7 观众用例允许一次重开以吸收同出口配额的抖动。
- 门禁实测：typecheck 0；services 711 / components 46 / scripts 14；`services/signaling` 174/174；两个 scope 覆盖率守卫 OK（services 91.27/83.83/84.69、components 65.30/70.43/42.86，预算 75.44% ≤ 80%）；e2e 9 passed；product-transfer 13 passed；build 716.04 kB。

状态: 完成 (第十二轮复评 must-fix 全部收口；门禁全绿，待推送与复评, 2026-11-14)

## 阶段 12：第十三轮复评后的收口（2026-11-14）

对应 `docs/design-scale-out.md` §8.15。三项复评（安全 92 / 产品 88 / 工程 90）的 must-fix 逐条收口：

- 安全：全局名额的「让出旧行」改成两阶段（reserve 只排除计数、不删行；registered 成功后才按 slotId + releaseToken 条件删除），杜绝「接管方在名额 RPC 途中断开 → 旧会话名额被永久吞掉」；分片模式新增 `action: 'replace'` RPC 与 `signal_session_slot_replace_failed` 指标。
- 产品：观众把「分享者不在线」单独分类（`sharer-unavailable`），不再先说「人数已满」再说「分享者暂时不在线」；推断分支通知改「可能人数已满」；终态卡的 `hadShareLink` 让「从未生成链接」与「链接已失效」两种失败各自说真话。
- 工程：CI 注释与设计文档的覆盖率/余量数字改为实测值并纠正「为什么先红」的归因；「当前」指针统一指向 §8.15；新增 `scripts/e2e-suite-inventory.test.ts` 机械绑定 screenshare / product-transfer 用例数（连续三轮漂移终结）；`FRAME_TIMEOUT_MS` 30s → 45s 只吸收抖动。
- 门禁实测：typecheck 0；services 714 / components 47 / scripts 16；`services/signaling` 175/175；两个 scope 守卫 OK（services 118 文件 91.33/83.76/84.72，components 13 文件 65.43/71.43/42.86，预算 75.44% ≤ 80%）；self-test 19+5+3；e2e 9 passed；product-transfer 13 passed。

状态: 完成 (第十三轮复评 must-fix 全部收口；门禁全绿，待推送与复评, 2026-11-14)

## 阶段 13：第十四轮复评后的收口（2026-11-14）

对应 `docs/design-scale-out.md` §8.16。三项复评（安全 90 / 产品 82 / 工程 90）的 must-fix 逐条收口：

- 安全：`seatTransferLost` 的接管不再写 `clientBySocket`（否则 4029 关闭会扣掉同 IP 另一条活会话的信用）；补两条能变红的契约测试——「registered 投递失败不得提交 replace」「commit replace RPC 失败必须记指标」。
- 产品：观众 `call.on('close')` 吃上 `sharerUnavailable`（死链不再先报「人数已满」）；死链 E2E 改用 MutationObserver 累积断言，抓 4 秒即消失的误报。
- 工程：CI/文档数字按最终工作树重测（75.47% / 10459 / 余 474；ScreenShare 2856 行；worker 89.22/75.37/79.61）；新增 `scripts/ci-wiring.test.ts` 钉住「门禁本身不能被一次编辑关掉」；用例清单正则支持 describe 内缩进。
- 门禁实测：typecheck 0；services 717 / components 47 / scripts 21；`services/signaling` 178/178；两个 scope 守卫 OK；self-test 19+5+3；e2e 9 passed；product-transfer 13 passed。

状态: 完成 (第十四轮复评 must-fix 全部收口；门禁全绿，待推送与复评, 2026-11-14)

## 阶段 14：第十五轮复评后的收口（2026-11-14）

对应 `docs/design-scale-out.md` §8.17。三项复评（安全 80 / 产品 87 / 工程 78）的 must-fix 逐条收口：

- 安全：分片模式下 `code='   '` 不再绕过「该 peerId 已被分享占用」的问询（判据改用 normalize 后的口令）；口令回源失败从「当成没查到」改成三态 + `503 + Retry-After`，不再让 shard 0 抖动把已绑定 peerId 退回无凭证路径。
- 产品：首帧前的媒体建连失败有独立结论（`'media-failed'`），不再先报「人数已满」；链接是否真的发布过用 `linkPublishedRef` 判定，不再靠 `room !== null`；`call.on('close')` 消费 `'sharer-unavailable'`（删掉只在测试里被引用的死函数）；429 冷却的入口守卫补 e2e。
- 工程：`ci-wiring.test.ts` 改为 job/step 感知解析，钉住四个 job 的必需 step 与「不得加 `if: false` / `continue-on-error`」；覆盖率政策用 `POLICY_CASES` 钉住真实阈值；`playwright.product.config.ts` 与两个上传 step、8787 空闲断言都被 inventory 测试绑定；新增 `scripts/debt-budget.test.ts`（结构债上限）与 `scripts/docs-current-pointer.test.ts`（「当前」指针不得悬空、历史快照不得被追溯覆盖）；文档补「结构债的解除路径」四阶段表。

状态: 完成 (第十五轮复评 must-fix 全部收口；门禁全绿，已推送并部署，2026-11-14)

## 阶段 15：第十六轮复评后的收口（2026-11-15）

对应 `docs/design-scale-out.md` §8.18。第十六轮工程复评（86）的三条 must-fix 全部收口：

- 跳过开关不再只挡字面量：`findWiringProblems()` 把「任意 `continue-on-error`、非清理/上传步骤的 `if:`、字段里的 `{{ }}` 表达式、未声明或超大的 `timeout-minutes`」都判为接线问题，并在真实 workflow 上做 9 处变异自证。
- 数字不再靠人重算：守卫新增 `--metrics`（静态统计），`scripts/docs-metrics.test.ts` 把文档最新章节与 `ci.yml` 的文件数、例外数、白名单行数/占比、余量、三个组件行数全部绑定，最新章节残留旧数字直接失败。
- 自测不再自称：「`--self-test` 成功文案」由 fixture 名字拼出，守卫自身测试断言精确数量（19/5/3/10）并逐条点名关键 fixture。

状态: 完成 (第十六轮 must-fix 全部收口；门禁全绿，已推送并部署, 2026-11-15)

## 阶段 16：第十七轮复评后的收口（2026-11-15）

对应 `docs/design-scale-out.md` §8.19。安全复评已达 96（must_fix 为空），产品（93）与工程（90）各剩一组同族残余：

- 产品：同一终态事件的「红条 + toast」双播还剩 3 处（观众重连耗尽、浏览器不支持共享、`getDisplayMedia` 非取消失败），全部删掉 toast，由常驻 assertive 红条唯一承载；并给「同文案只出现一次」补 e2e 断言（本地单测与 typecheck 抓不到重复 toast）。
- 工程：`docs-current-pointer.test.ts` 的指针正则放宽到 `见/以/指向/参见/参考/参照` + 允许缺 `§` + 支持「整段引号就是一个 8.N」；`ci-wiring.test.ts` 增加 `GATE_TEST_FILES` 完整性清单，断言七个门禁测试文件既存在、又真的被 `collectTestFiles(['scripts'])` 收集（改名成 `.spec.ts` 会立刻红）。

状态: 完成 (第十七轮 must-fix 全部收口；门禁全绿，已推送并部署 72a4ad2/b6891ab/3f79c91, 2026-11-15)

## 阶段 17：第十七轮补评后的收口（2026-11-15）

对应 `docs/design-scale-out.md` §8.20。补评把「回退就会红」补到了产品与工程各自最后一处：

- 产品：分享端两条失败路径（浏览器不支持、`getDisplayMedia` 非取消）原先没有任何自动化会因回退变红；现在 `e2e/screenshare.spec.ts` 各有一条用例断言红条 1 条、页面文本不含对应 toast 标题（先等 1.5s 再取 `body.innerText`，否则异步 toast 还没出现就通过）。另补「分享方停止后观众只收到一次共享结束」用例（正则 `共享方已(停止共享|结束共享)` 恰好 1 条），第七观众用例的 `first()` 换成 `toHaveCount(1)`。
- 工程：`ci-wiring.test.ts` 的 `GATE_TEST_FILES` 从七个文件扩到八个，补上 `scripts/component-import-smoke.test.ts`（改名 `.spec.ts` 会立刻红）。
- 顺手把容量用例（第七观众）在本机代理网络下的偶发抖动吸收掉：`setTimeout(600_000)`、补位尝试 3 次、补位 deadline 330s，用例语义不变。

状态: 完成 (补评 must-fix 全部收口；门禁全绿，已推送并部署 d9f114d/565fdb8/1cbca63, 2026-11-15)

## 阶段 18：第十八轮补评后的收口（2026-11-15）

状态: 完成（已提交推送并部署，2026-11-15）

对应 `docs/design-scale-out.md` §8.21：把「同文案恰好一次」的 e2e 断言从 `toHaveCount(1)` 改成 25ms 采样最大出现次数（对 4 秒内瞬时重复敏感），并把 `suspected-share-full` 无正向 e2e 的原因（e2e 难以确定性构造，逻辑与文案已由单测钉住）记为 residual。

## 阶段 19：UI 设计体系（2026-11-27）

对应 `docs/design-scale-out.md` §8.23 的本轮实测（门槛整改见 §8.22）。

目标：先把现有 UI 沉淀为可执行的设计框架，再据此做视觉优化，避免逐组件试色。

- 清理 `docs/` 下过时的审计、研究、演示脚本与历史计划。
- 新增 `docs/design/`：README（定位/原则/质量门槛）、`foundations.md`（颜色/字体/间距/圆角/动效/图标/焦点）、`components.md`（组件规格与代码地图）、`patterns.md`（三条主流程/错误/响应式/文案/可访问性）。
- 通过 `.gitignore` 白名单纳入 Git，并同步 `AGENTS.md`、`README.md`。
- 已知债务（发送卡重复信息、共享空态解释按钮、`slate-400` 对比度等）记录在 `patterns.md` §11，作为第一轮视觉优化的输入。

状态: 进行中（框架文档已建立；首轮 UI 细节、共享页宿主/观看两卡重构与动画计数已完成，继续按实际使用反馈微调）

## 阶段 20：前端审计修复（2026-12-07）

对应 `docs/design-scale-out.md` §8.23 的本轮实测（门槛整改见 §8.22）。

目标：修掉审计报告里的可访问性与首屏体积问题，不触碰信令与传输契约。

- viewport 解除禁止缩放；信息性小字提到 WCAG AA 对比度；贴底元素让出安全区。
- `Sender` / `Receiver` / `ScreenShare` 改 `React.lazy`，主 chunk 降到 261.86 kB，`chunkSizeWarningLimit` 回到 500。
- GooeyNav 订阅 reduced-motion 变化并修正导航语义；互动卡 tab 补齐 ARIA 关联与方向键；品牌区改为按钮。

状态: 本地分支 `audit/frontend` 已完成并验证，待合并。
