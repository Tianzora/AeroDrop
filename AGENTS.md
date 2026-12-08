# AeroDrop

浏览器即开即用的 WebRTC 文件传输与屏幕共享应用。P2P 优先，不可达时回退 TURN 中继；信令走自管 Cloudflare Worker + Durable Object + WebSocket。

线上环境：https://drop.tianzora.uno/

## 命令

```powershell
npm ci                                # 安装
npm run dev                           # 前端 vite
npm run dev:worker                    # Worker 本地开发（wrangler）
npm run typecheck                     # tsc --noEmit（应用源码 + e2e/）
npm run test:services                 # services/ 下 Node 测试
npm run test:components               # components/ 下 Node 测试
npm run test:all                      # test:services + test:components + test:scripts
npm run test:e2e                      # Playwright（自动起 vite preview :3401）
npm run test:e2e:rtc                  # RTC 专项
npm run bench:throughput -- --quick   # 传输吞吐基准（Node 模拟链路 + 微基准，详细见 docs/transfer-perf.md）
npm run build
npm run deploy                        # 手动发布（能生效，但绕过 Git 集成的构建记录，正常不用）
```

- 部署走 Cloudflare 的 Git 集成：推送到 `main` 即自动构建并发布到 https://drop.tianzora.uno/ ，这是常规路径。
- 产品级 E2E 走 `npm run test:e2e:product-transfer`，默认打 `AERODROP_BASE_URL`，未设置时用 `http://127.0.0.1:8787`。
- CI（`.github/workflows/ci.yml`）在 push/PR 上跑四个 job：`typecheck + tests + build`、`coverage gate (components, allowlist budget)`、`e2e (chromium)`、`e2e (product: transfer + screenshare, real Worker)`。
- `main` 已开分支保护（2026-11-15）：**必须走 PR**，四个 job 全绿才能合并；直接 `git push origin main` 会被拒（含管理员）。prefer `gh pr create` → 等 checks → `gh pr merge --squash --delete-branch`。Cloudflare 的 Git 集成只对 `main` 生效，所以合并之后才部署。
- 屏幕共享 E2E（`e2e/screenshare.spec.ts`）需要真实 Worker 信令，挂在 `test:e2e:product-transfer` 里一起跑；Chromium 用 fake display capture（三个 flag 在 `playwright.product.config.ts`），单跑某个用例：`npm run preview` 起 8787 后执行 `npx playwright test --config=playwright.product.config.ts -g "shares frames"`。
- `test:e2e`/`test:e2e:rtc` 的构建固定为 `vite build --mode e2e`：只有该模式会启用 E2E 测试钩子，生产构建里 `__AERODROP_E2E__` 不生效。
- 改完代码的顺序：`typecheck` → `test:all` → 相关 E2E。

## 硬约束

- 信令、连接策略、TURN 凭证、超时参数只在 `services/` 与 `constants/` 里改，不在组件中硬编码。
- 身份与口令：分享口令由 `/api/share-code` 签发并与随机 `peerId` 绑定（HMAC 校验在 `SignalingHub`），发送方 WS 必须带 `code` + `token`；**不要恢复“口令即 peerId”**（4 位旧口令已被拒绝，口令一律 6 位，自定义口令也必须走登记接口）。
  屏幕共享房号同样走这个登记接口（24h TTL、每 30 分钟续期；停止共享保留房间、不 revoke，房号继续续期；仅「结束并离开」closeRoom / 页面卸载时 revoke），**不要**让客户端自造 `AERO-` 房号。
- `services/connectionPolicy.ts`、`services/receive/committedReconnectPolicy.ts` 是连接降级与续传的唯一判定点，改行为改这里，不要在各调用方分叉。
- Vite 8 用 Oxc/Rolldown：`build.minify` 保持 `oxc`，不要恢复 `esbuild` minifier。
- `package.json` 的 `overrides.esbuild` 是为覆盖 Wrangler 依赖链上被钉住的旧 esbuild；升级 Wrangler 后先跑 `npm audit` 再决定能否移除。
- TURN 用 Cloudflare 短期凭证，Worker 端签发；前端不持有长期凭证，未配置时回退 STUN-only。
- 信令分片路由只在 `services/signaling/shardRouting.ts` 判定（`SIGNALING_SHARD_COUNT` 未设置=单例 DO，行为不变）；
  同一 peerId 必须永远映射到同一片，口令表仍只在 shard 0，跨片注册要回源查询而不是本地放行。
  分片模式（>1）下「每客户端 12 会话」改由 shard 0 的全局名额表计数，不能让每个片各算一遍。
  分片模式下跨片回源查口令要先过 `services/signaling/handshakeBudget.ts` 的 per-isolate 握手预算。
  跨片口令查询统一走 `services/signaling/shareCodeLookupBatch.ts` 合并成批量 RPC（同一窗口内的并发注册共用一次请求），不要退回「一次注册一次 RPC」。
  会话凭证：绑定后只认可轮换的 `sessionProof`，静态摘要只在首次注册的 10 分钟兜底窗口内有效；proof 轮换落库前必须重读绑定（读改写竞态），否则并发注册会把对方刚签发的 proof 挤掉。
  信令侧指标统一走 `services/signaling/signalingTelemetry.ts`：只放分片号/片数/失败原因这类标量，不放 peerId 之外的标识，也不放任何凭证。
  **日志行不能是整行合法 JSON**：Cloudflare Workers Logs 会把整行 JSON 拆成结构化属性，`message` 列留空，而告警 SQL 只能查 `message`。所以 telemetry 统一输出 `signaling_metric {json}`（前缀 + 一行），改这里会静默打断告警。
- 信令与凭证的时间/预算常量统一在 `constants/`：信令会话相关的在 `constants/signaling.ts`（会话绑定 24h、槽位 6h TTL / 30min 续期、proof 宽限 10 分钟、未知码预算 200 次/10s、TURN 凭证 TTL 与超时），分享码/屏幕共享房号的 TTL 在 `constants/transfer.ts`。`src/worker.ts` 与 `services/` 只引用，不得再内联一份数字。
- 屏幕共享：信令注册失败或重建耗尽必须进终态（停采集、清预览、链接失效、不显示绿色「正在共享」）；心跳超时走 `services/screenShare/viewerHeartbeatPolicy.ts`（后台标签页与传输健康要豁免，观众切后台不能被周期性踢掉）；上行上限走 `services/screenShare/bitratePolicy.ts` 的聚合预算，UI 不得把 `MAX_VIEWERS` 当画质承诺。
- 传输协议版本改动要同时改 sender/receiver 两侧与 `types/`，不能只改一端。
- 控制面消息（METADATA 等）的大小上限与分片统一走 `constants/transfer.ts` 的 `METADATA_CHUNKING`：分片发送在 `services/send/routeHandshake.ts`，单条消息不得超过 `MAX_MESSAGE_BYTES`（SCTP 单消息硬上限约 256 KiB）。改动分片格式要同时改两端的重组逻辑。

## 不要做

- 不提交 `node_modules/`、`dist/`、`test-results/`、`.wrangler/`、`.env*`、`.dev.vars*`。
- 不在 `components/` 里堆传输逻辑，也不为单个组件新增全局 CSS。
- 不新增只做透传的包装组件。

## 维护

- 人工段落（`命令`、`硬约束`、`不要做`、`资料库`、`深入文档`）由你维护：改动命令、依赖、目录结构或上述任一约束时，在同一次改动内更新本文件。
- 自动块由脚本生成，**不要手改**；要刷新就跑：

```bash
python D:/ovo/Documents/workspace/scripts/agents-md/render.py --root D:/ovo/Documents/workspace --write
```

- 改动影响项目定位或状态时，同步更新资料库笔记 `wiki/projects/<name>.md`。
- `docs/` 默认不入 Git，但 `docs/design/`（UI 设计框架：基础、组件、交互模式）、`docs/design-scale-out.md`（规模化设计、落地进展与未决风险）与 `docs/ROADMAP-next.md`（阶段状态）通过 `.gitignore` 白名单纳入版本控制；audit/research 类仍只留本地。

## 资料库

- 项目笔记：`D:\ovo\Documents\workspace\ObsidianVault\wiki\projects\aerodrop.md`
- 工作区根：`D:\ovo\Documents\workspace\`

<!-- agents:auto:begin · scripts/agents-md/render.py 生成，勿手改 -->
- 仓库：`https://github.com/Tianzora/AeroDrop.git`
- 分支：`main`
- 运行时：Node 22.12.0（`.nvmrc`）、包管理器 npm@10.8.2
- 脚本入口：`build` `build:demo` `deploy` `deploy:worker` `dev` `dev:demo` `dev:worker` `preview` `preview:demo` `preview:e2e` `test:all` `test:components` `test:e2e` `test:e2e:product-transfer` `test:e2e:product-transfer:raw` `test:e2e:raw` `test:e2e:rtc` `test:e2e:rtc:raw` `test:receive` `test:scripts` `test:send` `test:services` `typecheck`
- 锁文件：`package-lock.json`
- 顶层目录：`.github/` `components/` `constants/` `demo/` `dist-demo/` `docs/` `e2e/` `miniflare-email-store/` `public/` `scripts/` `services/` `skills/` `src/` `types/` `unslop-audit/`
<!-- agents:auto:end -->

## 深入文档

- `README.md` — 功能与连接模式
- `docs/` — 本地资料；其中 `design/`、`design-scale-out.md` 与 `ROADMAP-next.md` 已纳入 Git 白名单
- `docs/design/` — UI 设计框架：设计定位与原则、设计基础、组件规范、交互模式
