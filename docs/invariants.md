# AeroDrop 隐式不变量

本文件只记录本分支属性测试能够支撑的范围。证据中的测试名对应
`npm run test:property`；没有对应测试的条目明确标为「未证明」，不把
局部测试当作端到端证明。

运行方式：`npm run test:property`（默认 300 例/属性，`PROPERTY_RUNS`
可调，`PROPERTY_SEED` 固定种子；失败会打印 seed 与最小反例）。

截至本次（item 59），`property/` 下共 7 个测试文件、34 个属性/用例，默认
300 例/属性全绿。逐条修复提交与属性的对应关系见 `docs/property-bug-map.md`。

## 1. 同一席位同一时刻只有一个活跃连接

同一 `clientKey` 的会话席位计数不能被重复领取；接管只转移旧 socket，不增加
席位。否则同一出口 IP 可以借接管绕过每客户端会话上限。

证据：部分证明。`property/sessionSeat.test.ts` 的
`seat: takeover of the same client transfers the seat` 证明同 key 接管走
`transfer`；`seat limiter: quota caps acquires and release makes room` 与
`seat limiter: restore counts but never lets max + 1 in` 证明计数上限与释放后
复用。并发交错侧由 `property/concurrency.test.ts` 的
`concurrency: signaling seat limiter never lets more than the quota be active under any interleaving`
补上：用事件顺序模型驱动真实 `createSignalingSessionLimiter`，任意 acquire/
release 交错（含同一时刻竞争、释放先于获取）下活跃席位数恒 ≤ 配额；
`concurrency: the Durable Object slot ledger never holds more live slots than the cap`
用真实 sqlite 驱动 `applySessionSlotReserve`/`applySessionSlotRelease`，任意
交错下活跃名额 ≤ 上限。缺口：仍未在真实 Durable Object 里跑并发 fetch 与旧
socket 关闭的真实时序；上述证明依赖「单条同步临界区」，未覆盖跨 isolate 的
真实网络调度。

## 2. 房间销毁后不再产生信令广播

房间结束时若仍有定时器或监听器存活，销毁后还会向已离开的 peer 广播，造成
幽灵连接和凭证泄漏。

证据：证明（测试内参考模型）。生产侧没有单一可注入的「房间广播状态机」
——广播散落在 worker 的会话生命周期与 `services/screenShare/shareRoomExpiry.ts`
的一次性看门狗里；所以按任务允许的「优先纯测试内建模」，用可注入时钟/定时器
的参考模型把不变量写成可执行规格。`property/roomLifecycle.test.ts` 的
`room lifecycle: a destroyed room never broadcasts again on any interleaving`
生成任意事件交错（join/leave/notify/心跳/排期过期/destroy），断言一旦 `destroy`
（含过期看门狗触发的销毁），再把逻辑时钟推进任意长（500000ms）广播计数与投递
计数恒不变、挂起定时器清零、销毁后再调 `notify/join/leave` 均为 no-op。排期直接
复用生产函数 `planShareRoomExpiryCheck`。非空性由
`room lifecycle: the checker detects a room that keeps broadcasting after destroy`
保证：同样检查器对「销毁不清定时器 / 不拦广播」的回归版本必然抛错。
缺口：这是对「预期行为」的规格，真实 Worker 房间 DO 未在测试中直接驱动；若生产
新增独立的房间广播状态机，应把它接入该模型或替换模型。

## 3. 同一 share code 的 proof 轮换是线性的、不可回滚

proof 只能由新注册推进；旧 proof 在宽限期后失效，且并发注册不能把对方刚
签发的 proof 挤回旧值，否则会话会被降级或劫持。

证据：证明。`property/sessionProof.test.ts` 用真实 sqlite + 真实
`services/signaling/sessionStore.ts`（`planSessionAdmission` 只读 →
`commitSessionBindingRotation` 重读快照的条件写）建模读改写路径：
- `session proof: concurrent registrations cannot roll a proof back — exactly the first committer wins`
  让 k 个注册都在任何提交之前读到同一份空绑定（`expectedProofHash=null`），再按
  任意排列顺序提交；断言恰好一个非 superseded、且是提交顺序里的第一个，落库
  proof 等于赢家，其余全部 superseded——并发注册不能把新 proof 覆盖回旧值。
- `session proof: sequential rotations advance monotonically and retire the previous proof after the grace window`
  断言顺序轮换下存储 proof 单调前进、history 长度 ≤ `SESSION_PROOF_HISTORY_LIMIT`，
  旧 proof 在 `宽限到期时刻-1` 仍 `allow`、在到期时刻 `reject`。
- `session proof: the static secret window opens once and a later rotation never extends it`
  断言静态摘要窗口只在首次绑定打开、成功轮换不续期，边界时刻严格失效。

缺口：未启动真实 `SignalingHub`/WSServer 走完整 HTTP→WS 注册链路；但被断言的
`planSessionAdmission`/`commitSessionBindingRotation`/`shouldAcceptSessionAdmission`
正是 worker 生产路径上的判定与落库函数。

## 4. 分片序号 + 总长度唯一决定重组结果

同一组 `(index, total)` 无论到达顺序如何都必须还原同一份 JSON/字节流；
重复分片幂等，越界或非法 `total` 必须拒绝，否则重组结果取决于网络时序。

证据：证明（metadata 范围）。`property/chunking.test.ts` 的
`metadata: split → join reproduces the json`、
`metadata: out-of-order and duplicate chunks reassemble once`、
`metadata: non-positive total and out-of-range index are rejected` 与
`metadata: index outside a positive total is rejected` 覆盖乱序、重复与非法
total/index。文件分片的 `chunking: split → assemble is byte identical`
证明任意长度 split→assemble 字节相等，但文件分片本身没有显式 `index/total`
协议字段，因此该条不变量只对 metadata 重组成立。

## 5. 续传不会重复计数已确认字节

断点续传只能从已确认 offset 之后继续；重复计入已确认字节会让最终长度或
进度统计超过文件大小，并破坏 hash。

证据：证明。`property/confirmedBytes.test.ts` 两侧都建模：
- 接收侧：把每条 ACK 当成半开区间 `[start,end)`，已确认集合 = 区间并集并夹到
  `[0,fileSize]`。`confirmed bytes: ACK unions are idempotent and commutative and never exceed the file length`
  断言任意 ACK 序列（含负起点、超长、重复）下已确认字节 ≤ 文件长度、进度 ∈ [0,1]、
  进度单调不减，且正序/逆序/排序/加倍应用同一组 ACK 结果一致——重传、乱序、重复
  ACK 均不重复计数。
- 续传：`confirmed bytes: resuming from a clamped checkpoint and re-receiving the remainder sums to exactly the file length`
  用真实 `resolveCheckpointOffset` 把检查点偏移夹到 `[0,fileSize]`，再叠加重传的
  剩余后缀，并集恰好等于整份文件（不重复计数）。
- 发送侧：`confirmed bytes: the sender credit gate keeps persisted monotone and progress under 100%`
  用真实 `ReceiveCreditGate` 跑发送/ACK/重复 ACK/回退 ACK/窗口更新循环，断言
  persisted 单调不减、persisted ≤ sent ≤ total、进度 ≤ 100%。

缺口：接收侧 ACK 计数是对「已确认集合 = ACK 区间并集」的规格模型，未直接驱动
真实 `Receiver` 组件的 ACK 记账代码；发送侧直接用了真实 `ReceiveCreditGate`。

## 6. 限流窗口内成功次数 ≤ 配额

固定窗口内放行次数不能超过 `maxAttempts`；窗口边界后才恢复，否则限流器在
重试/并发下可被绕过。

证据：证明（顺序调用 + 同一时刻并发突发）。`property/rateLimit.test.ts` 的
`rate limit: allowed count in one window never exceeds quota` 与
`rate limit: denied until the window rolls, allowed at its boundary` 覆盖
第 N+1 次拒绝、边界恢复与 `retryAfterMs ≥ 1`；键表容量
`rate limit: key table is fail-closed and never exceeds its cap` 覆盖
fail-closed。并发侧由 `property/concurrency.test.ts` 的
`concurrency: a fixed-window rate limiter admits at most the quota from a same-instant burst`
补上：同一逻辑时刻的突发消费，放行数恰为 `min(maxAttempts, attempts)`。
缺口：属性在单 isolate/单线程事件循环内建模，未覆盖多 Durable Object isolate
或真实多线程并发——但 JS 单线程下同一时刻的突发已由同步原子性覆盖。

## 7. 并发不超发（席位 / 名额 / 限流在单线程事件循环下）

多个请求在同一事件循环里竞争同一配额（会话席位、DO 名额、限流窗口）时，
任何交错都不能让活跃并发数越过上限——否则「每客户端 N 会话」这类硬上限可
被并发抬高。

证据：证明。`property/concurrency.test.ts`：
- `concurrency: signaling seat limiter never lets more than the quota be active under any interleaving`
  事件顺序模型驱动真实 `createSignalingSessionLimiter`。
- `concurrency: the Durable Object slot ledger never holds more live slots than the cap`
  真实 sqlite 驱动 `applySessionSlotReserve`/`applySessionSlotRelease`，并回读
  账本计数与内存跟踪一致。
- `concurrency: a fixed-window rate limiter admits at most the quota from a same-instant burst`
  同刻突发放行数 ≤ 配额。
- `concurrency: async interleaving never exceeds the cap (and a stale-read gate is detected)`
  用可控微任务泵让 8 个异步 worker 在 await 之间真正互相穿插，断言「临界区无
  await」的原子门活跃数永不越过 cap；并用「读-await-写」非原子门做负向控制，
  证明上述断言能抓到超额（非空转）。

缺口：异步交错仍是在受控调度器里的确定性模拟，不是真实 `fetch`/WS 事件循环
时序；跨 isolate 的真实并发不在本属性范围内。
