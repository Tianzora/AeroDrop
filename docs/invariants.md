# AeroDrop 隐式不变量

本文件只记录本分支属性测试能够支撑的范围。证据中的测试名对应
`npm run test:property`；没有对应测试的条目明确标为「未证明」，不把
局部测试当作端到端证明。

运行方式：`npm run test:property`（默认 300 例/属性，`PROPERTY_RUNS`
可调，`PROPERTY_SEED` 固定种子；失败会打印 seed 与最小反例）。

## 1. 同一席位同一时刻只有一个活跃连接

同一 `clientKey` 的会话席位计数不能被重复领取；接管只转移旧 socket，不增加
席位。否则同一出口 IP 可以借接管绕过每客户端会话上限。

证据：部分证明。`property/sessionSeat.test.ts` 的
`seat: takeover of the same client transfers the seat` 证明同 key 接管走
`transfer`；`seat limiter: quota caps acquires and release makes room` 与
`seat limiter: restore counts but never lets max + 1 in` 证明计数上限与释放后
复用。缺口：未覆盖真实 Durable Object 中并发 fetch/旧 socket 关闭时序。

## 2. 房间销毁后不再产生信令广播

房间结束时若仍有定时器或监听器存活，销毁后还会向已离开的 peer 广播，造成
幽灵连接和凭证泄漏。

未证明。当前属性集没有房间生命周期模型，也没有可统计的 fake timers；需要
先抽出可注入时钟/定时器的房间状态机，再断言 `end` 后广播数为 0。

## 3. 同一 share code 的 proof 轮换是线性的、不可回滚

proof 只能由新注册推进；旧 proof 在宽限期后失效，且并发注册不能把对方刚
签发的 proof 挤回旧值，否则会话会被降级或劫持。

未证明。现有 `property/shareCode.test.ts` 只覆盖码生成、规范化、TTL 与显式
冲突，未触达 `SignalingHub` 的 proof 轮换和持久化读改写路径。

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

未证明。`chunking: resume from any offset yields the exact suffix` 只证明
`StreamingFileChunkReader` 从任意合法 offset 返回精确后缀、`fileOffset`
单调不回退；没有覆盖接收端 ACK/已确认字节计数与重传路径。

## 6. 限流窗口内成功次数 ≤ 配额

固定窗口内放行次数不能超过 `maxAttempts`；窗口边界后才恢复，否则限流器在
重试/并发下可被绕过。

证据：证明（顺序调用）。`property/rateLimit.test.ts` 的
`rate limit: allowed count in one window never exceeds quota` 与
`rate limit: denied until the window rolls, allowed at its boundary` 覆盖
第 N+1 次拒绝、边界恢复与 `retryAfterMs ≥ 1`；键表容量
`rate limit: key table is fail-closed and never exceeds its cap` 覆盖
fail-closed。缺口：属性按同步顺序调用，未模拟多 isolate/多线程并发；JavaScript
单线程事件循环下的并发交错尚未单独建模。
