# AeroDrop

浏览器即开即用的 WebRTC 文件传输与屏幕共享应用。P2P 优先，不可达时回退 TURN 中继；信令走自管 Cloudflare Worker + Durable Object + WebSocket。

线上环境：https://drop.tianzora.uno/

## 命令与发布

```powershell
npm ci                                # 安装依赖
npm run dev                           # 前端 Vite（:3000，代理 /api 与 /ws-signaling 到 :8787）
npm run dev:worker                    # Worker 本地开发（wrangler :8787）
npm run typecheck                     # tsc --noEmit（应用源码 + e2e/）
npm run test:all                      # test:services + test:components + test:scripts + test:property
npm run test:e2e                      # Playwright 浏览器套件（vite build --mode e2e + :3401）
npm run test:e2e:product-transfer     # 产品级 E2E（真实 Worker :8787，含文件传输与屏幕共享）
npm run bench:throughput -- --quick   # 传输吞吐基准（详见 docs/transfer-perf.md）
npm run build                         # 生产构建（./dist）
```

- 提交流程：`typecheck` → `test:all` → 相关 E2E。
- `main` 已开分支保护：**必须走 PR**，CI 四个 job（`verify`、`coverage-components`、`e2e`、`e2e-product`）全绿才可合并；合并后由 Cloudflare Git 集成自动构建部署。`npm run deploy` 仅作应急手动发布，常规流程不用。
- 本地演示调试台（`dev:demo` / `build:demo` / `preview:demo`、`tsconfig.demo.json`）为可选本地入口，`demo/` 不入 Git。

## 架构红线

- **安全与身份**：分享口令与屏幕共享房号统一走 `/api/share-code` 登记与 HMAC 绑定（6 位口令；屏幕共享房号 24h TTL、每 30 分钟续期、仅关闭房间或卸载时 revoke），**禁止恢复「口令即 peerId」或客户端自造 `AERO-` 房号**；TURN 凭证仅由 Worker 端短期签发，前端不持有长期凭证。
- **策略与常量单一来源**：连接降级与续传只在 `services/connectionPolicy.ts`、`services/receive/committedReconnectPolicy.ts` 判定；信令/传输超时与配额统一维护在 `constants/signaling.ts`、`constants/transfer.ts`，禁止在 `components/` 或 `src/worker.ts` 内联常量或分叉策略。
- **协议与分片对称性**：传输协议版本及 `METADATA_CHUNKING`（单条消息 ≤ `MAX_MESSAGE_BYTES`，受 SCTP ~256 KiB 硬上限约束）改动必须同步 sender、receiver 与 `types/`。
- **信令分片与可观测性**：分片路由、握手预算、跨片批量口令查询与 proof 轮换分别归口 `services/signaling/{shardRouting,handshakeBudget,shareCodeLookupBatch,sessionBinding}.ts`；指标日志统一走 `services/signaling/signalingTelemetry.ts` 输出 `signaling_metric {json}` 前缀格式（**禁止改为裸 JSON**，否则 Cloudflare Workers Logs 告警 SQL 的 `message` 列为空导致静默失效）。
- **构建与 E2E 隔离**：Vite 8 `build.minify` 保持 `oxc`；E2E 测试钩子（`services/e2eHooks.ts`）仅在 `--mode e2e` / `--mode demo` 生效，生产构建不可暴露。
- **组件边界与存量说明**：新增传输、信令与连接状态机逻辑必须落在 `services/`，不得继续向 `components/{Receiver,ScreenShare,Sender}.tsx` 三个存量巨型组件堆状态与定时器；不新增透传包装组件或单组件全局 CSS；不提交 `node_modules/`、`dist/`、`test-results/`、`.wrangler/`、`.env*`、`.dev.vars*`。

## 文档与资料

- `README.md` — 项目说明、信令接口、TURN 配置与测试说明
- `docs/design/README.md` — UI 设计框架（设计基础、组件规范、交互模式）
- `docs/design-scale-out.md` — 信令分片与屏幕共享 SFU 规模化设计及未决演进项
- `docs/invariants.md` — 隐式不变量与属性测试证据边界
- `docs/transfer-perf.md` — 传输吞吐基准与性能取舍边界
- 本地维护备注：项目笔记见 ObsidianVault `wiki/projects/aerodrop.md`；`docs/` 默认忽略，仅上述白名单文件纳入 Git。

<!-- agents:auto:begin · 按 Git 跟踪内容维护 -->
- 仓库：`https://github.com/Tianzora/AeroDrop.git`
- 分支：`main`
- 运行时：Node 22.12.0（`.nvmrc`）、包管理器 npm@10.8.2
- 脚本入口：`bench:throughput` `build` `build:demo` `deploy` `deploy:worker` `dev` `dev:demo` `dev:worker` `preview` `preview:demo` `preview:e2e` `test:all` `test:components` `test:e2e` `test:e2e:product-transfer` `test:e2e:product-transfer:raw` `test:e2e:raw` `test:e2e:rtc` `test:e2e:rtc:raw` `test:property` `test:receive` `test:scripts` `test:send` `test:services` `typecheck`
- 锁文件：`package-lock.json`
- 顶层目录：`.github/` `components/` `constants/` `docs/` `e2e/` `property/` `public/` `scripts/` `services/` `src/` `types/`
<!-- agents:auto:end -->
