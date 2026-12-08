# 组件规范

组件按「页面壳 → 流程卡 → 原子件」组织。每个条目给出职责、结构、状态、文案与代码位置；改组件前先读对应条目，改完同步回来。

## 1. 代码地图

| 组件 | 文件 | 职责 |
| --- | --- | --- |
| App shell | `App.tsx` | 画布、Header、模式切换、3D 翻面、互动浮层 |
| AppModeNav | `components/AppModeNav.tsx` + `components/vendor/GooeyNav.tsx` | 顶部三模式液体导航（发送 / 接收 / 屏幕共享） |
| Sender | `components/Sender.tsx` → `components/sender/SenderUI.tsx` | 选择文件、配置、口令、设备与传输 |
| Receiver | `components/Receiver.tsx` → `components/receiver/ReceiverUI.tsx` | 输入口令、等待、接收与保存 |
| ScreenShare | `components/ScreenShare.tsx` → `components/screen-share/ScreenShareUI.tsx`（拆分 `ShareStagePrimitives.tsx` / `ViewerStageView.tsx` / `SharerStageView.tsx`） | 共享舞台、实时链接、观众与房主视图、错误终态 |
| InteractionDrawer | `components/screen-share/InteractionDrawer.tsx` | 移动端底部互动抽屉（承载 ChatPanel） |
| ChatPanel | `components/screen-share/ChatPanel.tsx` | 聊天 / 语音两个标签页 |
| WakeSlider | `components/screen-share/WakeSlider.tsx` + `WakeSlider.css` | 语音成员音量滑块 |
| ConfirmDialog | `components/screen-share/ConfirmDialog.tsx` | 破坏性操作的确认对话框 |
| TransferProgress | `components/TransferProgress.tsx` | 进度卡与进度条 |
| CodeSlots | `components/CodeSlots.tsx` + `codeSlotsStyles.ts` | 6 位口令展示与校验动画 |
| FileTypeIcon | `components/FileTypeIcon.tsx` | 文件类型图标与底色 |
| ProfileMenu | `components/profile/ProfileMenu.tsx` | 头像菜单（隐私/设置入口） |
| PWAInstallPrompt | `components/PWAInstallPrompt.tsx` | 安装提示 |
| Toast | `components/toasterProps.ts` + sonner | 轻量结果反馈 |
| ErrorBoundary | `components/ErrorBoundary.tsx` | 渲染错误兜底 |
| Design tokens | `index.css` | 颜色、圆角、阴影、动效、全局焦点 |

## 2. 页面壳

### 2.1 AppHeader

- **结构**：左侧品牌块（`bg-brand-600`，`rounded-xl`，内嵌白色箭头图标）+ 产品名；右侧网络风险提示（琥珀胶囊）、个人菜单、PWA 安装入口。
- **尺寸**：高 56 / 64；内容 `max-w-5xl`，左右 16 / 24 / 32；白底，下边框 `slate-200`。
- **规则**：品牌块是唯一使用实心主色的非操作元素；提示胶囊只在存在中继/风险时出现，不常驻。

### 2.2 AppModeNav（ModeSwitcher）

- **结构**：`AppModeNav.tsx` 包装 `vendor/GooeyNav.tsx`，提供发送 / 接收 / 屏幕共享三项液体动效导航；订阅 `prefers-reduced-motion` 实时变化，开启减少动效时取消 rAF 并直接落终态。
- **交互**：点击或左右滑动切换；面板区执行 3D 翻面（离开 120ms、到达 170ms、边缘缩放 0.985）。传输/连接进行中禁止侧滑切走，点击切换需先确认或禁用。
- **可访问性**：容器 `<nav aria-label="主导航">`，激活项使用 `aria-current="page"`。

### 2.3 PanelCard

所有单页共用的外层卡片：`w-full max-w-xl mx-auto bg-white rounded-card border border-slate-100 shadow-card`，内边距 16（移动）/ 24（桌面），入场 `slide-up` 240ms。

- 屏幕共享卡与接收卡使用同一最小高度 512（移动）/ 560（桌面）；内容少时保持基线，内容多时随内容增高，不使用卡内滚动或裁切。

- 一屏只出现一张 PanelCard；房间壳（共享进房后）例外，它使用更宽的舞台 + 侧栏/浮层。
- 卡片内不再嵌套带阴影的卡片；分组用 `slate-50` 底或 `slate-100` 分隔线。

## 3. 操作

### 3.1 按钮层级

| 层级 | 规格 | 用例 |
| --- | --- | --- |
| 主按钮 | `bg-brand-600 text-white rounded-full`，高 44–56，`font-bold`，hover `brand-700`，active `scale-[0.99]` | 创建分享、确认并下载、开始共享 |
| 次按钮 | 白底、`border-slate-200`、`rounded-full`，高 36–44，`text-sm` | 取消、复制、邀请、互动 |
| 文字按钮 | 无底无边，`brand-600` 或 `slate-600`，高 ≥32 + 透明 padding | 重新开始、返回 |
| 危险按钮 | 实心 `red-600` 白字，或白底 `red-200` 边 + `red-600` 字 | 停止分享（实心）、结束并离开（描边） |

规则：一个视图最多一个实心主按钮；同一区域的两个按钮高度一致；图标在文字左侧 6–8px；禁用态用 `slate-300`，不降低整体透明度。

### 3.2 图标按钮

- 视觉尺寸 28 / 32 / 36 / 40；触达区通过外层 padding 补到 ≥44。
- 必须有 `aria-label`；tooltip 只在图标含义不唯一时使用。
- 复制类按钮点击后图标切换为对勾，同时出现 toast，持续 1.5–2s 后复原。

## 4. 发送流程组件

### 4.1 UploadDropzone

- **空闲**：`border-2 border-dashed border-slate-300 rounded-card`，外层 12px，点击区纵向 28 / 40、横向 24 / 32；中央 64px `brand-50` 圆 + 上传图标（hover 放大 1.1 / 旋转 12°）；主文案 20px `slate-700`「点击或拖拽文件」，不再放副文案；下方白底胶囊「选择文件夹」是独立原生按钮（图标 `aria-hidden`），不与主区域嵌套；整块 `role="group"` + `aria-label="添加文件或文件夹"`，主区域与文件夹胶囊各为 `<button>`，都可用 Enter/Space 触发并显示 `focus-visible` brand 环。
- **拖拽**：边框 `brand-500`、底 `brand-50`、`scale-[1.02]`、`shadow-xl`，主文案变「松开添加」。
- **交互**：点击任意区域打开文件选择；文件夹按钮阻止冒泡并打开目录选择；键盘 Enter/Space 等价点击。
- **文案边界**：空态只解释一次；选中文件后该区域整体消失，不保留重复说明。

### 4.2 FileSummary / FileList

- 单文件：`slate-50` 底、圆角 12、内边距 16；48px 文件图标块；文件名 14px 粗体截断；大小 12px `slate-500`；右上 40px 关闭按钮。
- 多文件：头部 `slate-50` 显示「已选择 N 个文件 / 总大小」；列表 `max-h-48` 可滚动，行高约 32，文件名 12px。
- 超过可视数量时只滚动列表，不撑高卡片；关闭按钮清除全部选择。

### 4.3 配置表单

- 两列网格（移动单列），间距 16；标签 12px `slate-500`；控件高 44、圆角 12、1px `slate-200`。
- 口令可选「随机」或「自定义」；自定义只允许数字，固定 6 位；错误显示在表单下方 `red-50` 条 + `AlertCircle`，文案说明如何修正。
- Enter 提交；提交中主按钮禁用并显示加载态，不改变布局高度。

### 4.4 ShareCodeDisplay

- 标签 12px；6 位数字 `font-mono text-4xl font-bold text-brand-600`，逐位入场（Y 6→0、透明、220ms、间隔 25ms）。
- 复制按钮 36px 高胶囊，成功变 `emerald-50 / emerald-300 / emerald-700` 并显示「已复制」。
- 下方虚线分隔（左右负边距对齐卡片边缘），再进入链接与元信息。

### 4.5 MetaRows

- 每行：标签宽 64、12px `slate-500`；值 12–14px；链接 `font-mono` 截断；行尾 28px 复制图标。
- 状态值用 14px `brand-600` 中等字重；失效链接加删除线并转 `slate-400`，下方琥珀提示说明原因与下一步。

### 4.6 DeviceList

- 标题 12px「设备传输列表 (N)」；`divide-y slate-100`；行内边距 10。
- 状态点 6px：live `brand-500` + 1.6s 扩散；waiting `slate-400` + 2.4s 呼吸；done `emerald-500`。
- 设备名 14px 中等、截断；连接类型 12px（中继用 `amber-600`）；状态列右对齐、宽 56、12px。
- 列表为空时不显示标题，避免出现「设备 (0)」。

### 4.7 Sender 状态机

| 状态 | 主体 | 主操作 |
| --- | --- | --- |
| IDLE | 上传区 | 选择文件 |
| CONFIGURING | 文件摘要 + 表单 | 创建分享 |
| GENERATING_CODE | 32px 旋转 + 「获取网络配置… / 连接信令服务…」 | 无（可取消） |
| WAITING | 口令 + 链接 + 设备列表 | 复制口令 |
| CONNECTED / TRANSFERRING | 口令 + 设备列表 + 进度卡 | 停止分享 |
| ERROR | 红色图标 + 说明 | 返回重试 |

底部「停止分享」全宽 48、`red-600` 实心；分享失效时改为「重新创建分享」。

## 5. 接收流程组件

### 5.1 CodeSlots

- 6 个槽位，默认尺寸 44（窄于 360px 时 38）、间距 8、圆角 12；空闲底色 `slate-50`，已填 `white` + 1px `slate-200`，错误 `red-600`。
- 动画：落位 bounce 0.2 / settle 0.35 / rise 8 / cascade 20ms；成功时逐位下沉 + 对勾（总时长 ≤600ms）。
- 输入：隐藏 input 承接键盘与粘贴，支持退格、方向键；`aria-label="6 位口令"`；错误通过 `aria-live="polite"` 播报。
- 键盘（数字键盘）是移动端主输入方式：3 列网格，按键高 56（桌面）/ 44（窄屏），圆角 12，底色 `slate-50`，粘贴键 `brand-50`。

### 5.2 Receiver 元信息与操作

- 等待：32px 旋转 + 标题/说明 + 白底描边「取消」。
- 已连接：发送方、文件名（多文件显示「N 个文件」+ 层叠图标）、大小三行；主按钮「确认并下载」；支持续传时显示「继续下载」「重新下载所有」。
- 传输中：进度卡 + 红色浅底「取消」。
- 完成：「下载完成」+「接收下一个」。
- 错误：「传输失败」+ 说明 +「取消 / 重试」。

## 6. 共享组件

### 6.1 共享头部

- 未进房：居中标题 20px + 说明 13px。
- 进房后：单行左对齐，36px `rounded-control` 状态图标 + 15px 标题截断；标题下是 11.5px 状态行。状态文案做成 11px 胶囊（live `emerald-50/700` + 呼吸点，等待/过期 `amber-50/700`），后接 Users 图标的人数与 Clock 图标的已共享时长；时长在 `sm` 以下隐藏。人数与时长用 `@number-flow/react` 做滚动，另给 `sr-only` 稳定文本；开启 reduced-motion 时不动画。右侧「互动」32px 胶囊。
- 状态图标底色随状态：live `emerald-50/600`，等待 `amber`，未开始 `brand`。
- 共享态纵向节奏：头部下 24、视频下 24、链接条到操作条约 20–24；卡内上下内边距 24（桌面）/ 20（移动），三段间距视觉一致。
- 观众端标题为「观看屏幕」，标题下用 `slate-500` 的「正在观看对方的屏幕」说明，不另加状态胶囊。

### 6.2 实时链接条

- `slate-50/70` 底、1px `slate-200/80` 边、圆角 12、内边距 6。
- 左侧 32px 白底图标砖（`ring-1`）：观众 `Link2` + `slate-200/70` ring；宿主 `UserPlus` + `brand-100` ring + `brand-600` 图标。
- 上方一行 10px 标签：`实时链接`（`slate-400`、大写字距）；宿主额外一枚 `邀请观众`（`brand-600`）；下方链接 `font-mono 12px` 截断。
- 右侧「复制」32px 胶囊 + 分享 32px 圆；保留 `复制分享链接` / `分享链接` 可访问名称，成功后「已复制」。
- 下侧 12px 说明只在等待开始、等待共享者重新开始、或尚未进房时出现；观众正常观看时不显示额外提示。失效时行内出现「重新开始共享」+ 倒计时 + 琥珀说明。
- **底部操作条**：不再使用凹槽式分段底与轨道滑块；直接一排 40 高胶囊：主操作实心或描边（开始共享 `brand-600` 实心、停止共享白底 `ring-slate-300`），次要操作为纯文字胶囊（切换窗口），结束/离开用红字 ghost。宿主「切换窗口 / 停止共享 / 结束房间」，观众「顶替共享 / 离开房间」。按钮增删与宽度变化用 `layout` 弹簧分/合，主操作自身就是被强调的那一颗。

### 6.3 ShareStage

- 容器 16:9、圆角 16、`slate-900` 底、1px `slate-100` 边；全屏时 `h-screen`、去圆角。
- 窗口化骨架：深色窗口、3 个圆点、骨架条、底部控制条；可关掉 body / controls 作为空态背景，其余用于加载，不伪造视频内容。
- 视频 `object-cover`；上下 72px 黑色渐变保证控制条可读。
- 控制条：底部 12、居中、黑 65% + 模糊、胶囊；按钮 36px（静音 / 画中画 / 全屏）。
- 质量 chip：顶部右侧，11–12px，黑 45% 底，白字；全屏时顶部左侧显示「正在共享」chip。

### 6.4 共享空态

- **未进房**：虚线 2px `slate-300`、圆角 24、最小高 320；64px `brand-50` 圆 + `MonitorUp` 30；主文案 20px「还没有开始共享」；说明 14px；来源标签 12px（整个屏幕 / 单个窗口 / 浏览器标签）；整宽主按钮。
- **进房但无人共享**：复用深色窗口化骨架（关闭窗口内容与假控制条），圆角 16、最小高 320；左上「房间保留中」绿色状态胶囊；中央 48px 半透明图标砖 +「还没有人共享屏幕」+「房间、聊天和语音仍然保留，开始共享后即可继续。」；底部悬浮来源说明胶囊（整个屏幕 / 单个窗口 / 浏览器标签）；入口 240ms / 8px 上移淡入（reduced-motion 关闭）；底部「开始共享」实心 44 +「结束并离开」红色描边 44。
- **暂停**：视频覆盖黑 45%，白字「共享已暂停」+ 说明 + 琥珀 chip「已停止 · 房间保留」。
- **失效 / 错误**：红色浅底横幅（`role="alert"`、`aria-live="assertive"`）可关闭；观看方终态用 56px `MonitorOff` 圆 + 说明 +「重试 / 取消」。

### 6.5 连接中

- 四段进度条：active 宽 28、done 宽 14、pending 宽 8；颜色 `brand-500 / brand-300 / slate-200`。
- 文案按阶段：获取网络配置 → 连接信令服务 → 建立媒体通道 → 等待屏幕画面。
- 提供「取消连接」胶囊；阶段推进不做假进度百分比。

### 6.6 ChatPanel

- 白卡、圆角 24、1px 边、`shadow-card`；头部 15px 特粗标题 + 状态点（已连接绿 / 等待琥珀）+「N 人在房间」12px。
- 标签容器 `brand-50` 胶囊，内边距 6；激活白底 `brand-600` 字 + 小阴影；徽标 10.5px。
- 聊天区 `space-y-3`、内边距 16 / 12；空态 56px `brand-50` 圆 +「还没有消息」/「聊天尚未连接」。
- 消息头像 28px（我方 `brand-600`，对方 `slate-100`）；meta 11px `slate-500`；气泡 13px / 1.55、内边距 14 / 10；我方 `brand-600` 白字、右下小圆角；对方 `#f1f5f9` + `slate-800`、左下小圆角；最大宽 85%。
- 输入区上边框、内边距 12；胶囊底 `#f6f8fb`、聚焦变白 + `brand-300` 边 + 3px `brand-50` ring；发送按钮 36px 圆，禁用 `slate-300`。
- 语音标签：成员行头像 36px、名字 13.5px 粗体、状态 11.5px，发言中显示绿色波形，音量调节使用 `WakeSlider`。
- 标签可访问性：使用 `useId` 配对 `id` / `aria-controls`、roving `tabIndex` 与 `ArrowLeft`/`ArrowRight`/`Home`/`End` 键盘导航。
- 响应式承载：桌面宽屏浮于右侧，移动端改由 `InteractionDrawer` 底部抽屉呈现（支持下拉手势关闭与焦点圈闭）。

### 6.7 ConfirmDialog

- 手写 WAI-ARIA Dialog：`role="dialog"`、`aria-modal`、标题/说明关联；焦点循环、Esc 关闭、遮罩点击关闭、关闭后焦点还原。
- 结构：标题 16px、说明 14px `slate-500`、右侧或底部「取消」+ 破坏性确认；确认按钮红色，默认焦点在取消。
- 使用 Motion 做 160–200ms 的透明度/缩放；`prefers-reduced-motion` 时直接显示。
- 现用于 `ScreenShareUI.tsx` 中的「结束房间」与「离开房间」确认。

## 7. 反馈组件

### 7.1 TransferProgress

- 进度条：轨道高 6、`slate-200/80`、圆角；填充 `brand-500`（进行中）/ `emerald-500`（完成），弹簧 140/24/0.6；未完成叠 1.5s 线性高光。
- 进度卡：圆角 12、内边距 16；进行中 `slate-50/80`，完成 `emerald-50/70`；文件名 14px 粗体；百分比 `font-mono text-2xl` + 数字弹簧；字节/速度/剩余 12px；速度 `brand-600` + 下箭头。
- `role="progressbar"` + `aria-valuenow/min/max`；完成时显示 28px 绿色对勾圆。

### 7.2 Toast

- 使用 sonner；圆角 12；浅色白底、`#e2e8f0` 边、`#0f172a` 字。
- 只用于「已复制」「已保存」等瞬时确认；错误若需要用户处理，必须同时出现在页面内，不能只靠 toast。

### 7.3 空态 / 错误 / 加载

- 空态：浅色圆底 + 单色线性图标 + 一句标题 + 一句说明 + 一个操作（可选）。
- 错误：阻塞性错误用卡片内红色横幅；非阻塞错误用行内红字；两者都说明「发生了什么 + 怎么办」。
- 加载：短任务用旋转图标 + 进行时文案；长任务用阶段条或骨架；不使用假进度。

## 8. 其他

- **ProfileMenu**：头像入口，菜单项 14px，危险项红色；点击外部/Esc 关闭。
- **PWAInstallPrompt**：底部或卡片内提示，提供「安装」与「以后再说」；不重复弹窗。
- **ErrorBoundary**：白卡 + 错误说明 + 重新加载按钮；不暴露堆栈到界面。
- **FileTypeIcon**：按扩展名映射图标与浅色底；未知类型用通用文件图标，不猜测。

## 9. 组件改动检查

1. 是否复用了现有令牌与层级，而不是新增颜色/圆角/阴影？
2. 是否覆盖 hover / focus-visible / active / disabled / 加载 / 错误？
3. 触达是否 ≥44px，图标按钮是否都有 `aria-label`？
4. 文案是否只说一次，且按钮以动词开头？
5. 390 / 768 / 1440 三档是否无溢出、无错位？
6. 是否同步了本文件与对应测试？

