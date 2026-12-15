# DeepSeek Bot 二次开发计划书 v2

**唯一应用基线为 [OpenMausBot 开源版 v0.1.206](https://github.com/milind-soni/OpenMausBot/tree/7ba542e05ee533c97db254984ba2e2b185a483f3)。** 本版取代 v1。直接在原工程中扩展 DeepSeek，桌面、服务端和 Pages 共用原版 React 应用。Chat Demo 仅供核对官方 API 协议、提取必要的编解码逻辑和测试样例。

## 1. 用户体验与变更边界

用户打开应用，看到与锁定版本一致的 Bot 名册、会话、输入框和计算机入口。首次使用只填 DeepSeek 官方 Key。用户在同一对话中做研究、整理文件、修改项目，能看见 Bot 操作、回答追问、批准或拒绝请求、打开原生 Harness 继续工作，最终从原聊天拿到成果。关闭网页后，交给自托管服务的工作继续执行。

| 原工程部分 | 保留 | 本项目改动 |
|---|---|---|
| React、Vite、Tailwind、Electron | 原目录、依赖锁、启动链和打包入口 | 改品牌、数据目录、默认服务及发行目标 |
| 侧栏、会话、成员面板、模型选择器、输入框 | 原组件、菜单、快捷键、字号、间距、动效、主题和移动布局 | 增加余额、思考、搜索、语音和 DSH 入口 |
| 多 Bot、群聊、频道、收件箱、团队模板 | 原身份、会话归属、@、委派、权限、存储和恢复逻辑 | 预置 DeepSeek、工程师、研究员、办公助手、自动化助手 |
| 计算机、应用、Skills、MCP、定时任务、审批 | 原状态流、授权、控件、设置和操作记录 | 接入 DSH 事件与扩展目录，同一个操作只审批一次 |
| 模型服务 | 原驱动注册、实例配置、目录和可用性判断 | 默认 DeepSeek 官方，保留现有可选供应商和自定义实例 |
| 网络与发行 | 原本机与个人服务器能力 | 默认关闭上游遥测、商业引导和上游自动更新，使用本项目发布渠道 |

以 OpenMausBot 作为逐屏比对对象，以 [Grok Bot](https://docs.grok.com/grok-bot/overview) 作为任务能力对标对象。新增控件沿用上游设计语言和已有设置入口。不得替换成 Chat Demo 页面、另建同功能组件库、套 iframe 或让两个客户端各自维护一份 Bot 和消息。保留 OSS 功能。原品牌商标、吉祥物和企业专有代码不随本项目发布。

## 2. 基线迁移与回退

1. 保存旧原型和未提交工作，记录 Git 对象及来源。基于现有仓库在迁移分支工作，保留 main 历史，禁止覆盖用户其他改动和强推。先核实仓库状态和归档完整性。
2. 取上游提交 `7ba542e05ee533c97db254984ba2e2b185a483f3`。以该提交的 Git 树校验文件路径、内容、执行位和符号链接。将 OSS 工作树直接置于仓库根，使用上游 pnpm workspace 和锁文件。遗漏或损坏的下载不能作为基线。排除 enterprise、上游发布密钥及面向其基础设施的自动发布任务，保留 LICENSE、NOTICE、第三方许可和变更说明。记录排除清单及原因。
3. 将导入、品牌变更、DeepSeek 功能、DSH 适配分开提交。第一个可运行版本必须能追溯到原版入口。保留一份上游干净构建的 screenshot 和 DOM，用于校验实际差异。禁止先重写首页再补上游文件。
4. 旧原型只迁移经过测试的协议逻辑、插件清单、SDK、配对凭据处理和 DSH 桥接测试。迁移后移除旧入口、独立 Electron 壳和重复状态仓库。现有 Pages 预览在新版通过验收前继续提供。老用户可导出并主动导入聊天和附件，导入前预览、去重、备份，禁止自动读取或分享密钥。
5. 原版数据目录、应用 ID、URL scheme 与更新源改为 DeepSeek Bot 独立命名。用真实数据迁移副本测试，失败可恢复。后续更新上游单独开分支，先跑基线套件再合并。

### 逐屏验收

用相同测试数据和固定时钟在 CI 构建上游和二开版。至少覆盖 1280×778、1440×900、390×844、浅色和深色。对比首次启动、空闲主页、长对话、Bot 编辑、模型菜单、频道、审批、计算机、插件和设置。遮盖动态时间和头像后检查成对截图，逐项记录品牌和明确新增控件之外的偏差。验证键盘焦点、折叠恢复、滚动、窄屏和空状态。没有真实渲染证据不标记为还原完成。

## 3. 已定位的二次开发入口

| 上游源码 | 操作 |
|---|---|
| [package.json](https://github.com/milind-soni/OpenMausBot/blob/v0.1.206/package.json)、[src/main.tsx](https://github.com/milind-soni/OpenMausBot/blob/v0.1.206/src/main.tsx) | 沿用 pnpm 10.33.0、Vite、原启动和主题逻辑，以及 electron/boot.mjs 桌面入口 |
| [src/components](https://github.com/milind-soni/OpenMausBot/tree/v0.1.206/src/components) | 原地扩展 Sidebar、Composer、ModelPicker、ApprovalCard、ComputerPanel 和 Bot 设置 |
| [src/state](https://github.com/milind-soni/OpenMausBot/tree/v0.1.206/src/state) | 复用首屏快照、API、流式回复、队列回执、频道和会话导航 |
| [server/instance-fleets.ts](https://github.com/milind-soni/OpenMausBot/blob/v0.1.206/server/instance-fleets.ts) | 保留已有 deepseekAgent，区分原生聊天模型与 DSH 工作模型，保留其他实例 |
| [server/drivers/acp/deepseek.ts](https://github.com/milind-soni/OpenMausBot/blob/v0.1.206/server/drivers/acp/deepseek.ts) | 延用模型标识、推理档位、用量和审批适配，检查新版 DSH 与 ACP 的兼容性 |
| [server/drivers/openai-compat.ts](https://github.com/milind-soni/OpenMausBot/blob/v0.1.206/server/drivers/openai-compat.ts) | 复用多实例、模型拉取、工具与图像能力，完善图形配置和错误反馈 |
| [server/tts/deepseek.ts](https://github.com/milind-soni/OpenMausBot/blob/v0.1.206/server/tts/deepseek.ts) | 复用 transcribe、synthesize 与音色选择，接到官方凭据 |
| [server/harness](https://github.com/milind-soni/OpenMausBot/tree/v0.1.206/server/harness) | 通过 Registry 和事件总线接入 DSH，延用原有 HTTP、SSE 和客户端状态流 |

### 3.1 聊天与模型

- 用户配置一次官方 Key，聊天、余额、语音和 DSH 共享同一凭据引用。桌面和服务器在宿主管理密钥，渲染端仅展示配置状态。纯网页默认会话内保存，用户主动选择后可记住。日志、导出和插件目录不得含密钥。
- 在上游驱动契约下补齐官方聊天。依据 [Chat Demo](https://github.com/deepseek-ai/chat-demo/tree/v0.1.4) 对接 Messages、Files、SSE、思考档位、联网搜索、网页引用、OCR、ASR、TTS。保留上游流式渲染、停止、编辑、重试、附件和语音通话控件。对照真实协议样例验证中文分片、断流、引用编号、语音中断。
- 通过 [模型接口](https://api-docs.deepseek.com/zh-cn/api/list-models/) 拉取模型和能力。官方余额按 [余额接口](https://api-docs.deepseek.com/zh-cn/api/get-user-balance/) 分币种展示，详情有赠金和充值。启动、回到前台及可见时每 60 秒静默刷新，提供手动刷新。更换 Key 清空旧余额，防止过期请求回写。
- 延用上游 [自定义实例](https://github.com/milind-soni/OpenMausBot/blob/v0.1.206/docs/custom-engines.md)。允许地址、密钥、测试连接、发现模型、手填和逐 Bot 默认值。模型请求锁定发送时的渠道。第三方渠道不接收官方 Key、内部消息签名和不支持的工具。遇到浏览器跨域限制显示原因及自托管连接选项。

### 3.2 工作与 DSH

- 工作按“聊天、自动、工作”选择，支持 /work、/dsh。新任务先确认目标设备与工作区。沿用上游 Bot、线程和 turn 身份，持久化到 DSH workspace、session、request 和已确认事件序号的映射。重复提交与重连必须去重。
- 内置固定版本的 Node 和 [DSH](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.3.0-rc.2)。保留上游 ACP 驱动兼容旧配置。要求直接查看原生 Web UI 的新工作会话，由同一 DSH Web profile 和 Session Controller 执行，走原有 ProviderDriver 和事件总线。禁止 ACP 和 Web 两边同时提交同一个任务。先在 CI 验证一条真实 Session 的提交、查看、追问和停止。
- 将 follow 和状态快照映射到原卡片。显示队列、步骤、工具、子智能体、文件、Diff、用量、错误及成果。受理和完成分开记录，取消活动轮次保留队列。审批按会话与请求 ID 应答，原生端和 Bot 端任一处理后同步关闭。断线恢复只能读取已有任务。
- 在原 Electron 计算机面板打开隔离的 WebContentsView，主进程持有回环登录地址，定位相同会话。隐藏后持续执行。原生 UI 提供终端、文件、设置、市场及接管。macOS、Windows 按系统与应用授权开放 DSH Computer Use，其他平台保留上游可用能力并显示实际支持状态。浏览器任务优先沿用原浏览器集成，额外 MCP 显式启用。
- 长期 Bot 和临时子智能体分别呈现。全局、项目、Bot 和会话记忆可查看、停用、修改、删除及追溯。频道共享上下文限明确授权内容。自动化沿用上游 routines，映射定时、事件触发、暂停和历史。只允许一个调度器负责同一任务。

### 3.3 插件生态和 Web 配对

- 沿用上游 Apps、Skills、MCP 和团队导入入口，统一呈现 Bot 声明式扩展和 DSH 原生 Bundle。区分来源、权限、版本、适用 Bot、工作区、平台及执行宿主。保留 DSH Profile、Cordis、Patch、引擎兼容性、市场、工具和客户端模块。
- Bot 层提供预设、快捷命令、表单、卡片、主题、工作流、触发器和团队。仅解析已知声明，预览后执行。可执行插件放到 DSH 运行。管理依赖、冲突、启停、配置迁移、锁定、回滚及卸载。提供 SDK、Schema、CLI、社区 PR 发布、多源索引、摘要校验、12 个实用扩展、3 套团队、DSH 和 MCP 示例。
- 桌面与自托管使用上游 Server。Pages 构建同一份 Vite 应用，配置仓库子路径。纯网页模式在现有 API 和快照边界实现浏览器适配，提供本地持久化、官方聊天和跨端插件。不能依赖 Node 的操作显示配对入口。首屏、刷新和静态资源均需从真实 Pages 地址测试。
- 配对沿用上游会话和远程传输机制。个人服务提供 HTTPS、短时一次性配对码、设备撤销、来源和工作区检查。工作通过受限 API、SSE 和独立授权的 DSH 查看入口完成。断开浏览器不停止宿主。提供 Docker、Compose、备份和升级说明。

## 4. 实施顺序和交付门槛

| 顺序 | 可独立验收的交付 | 通过条件 |
|---|---|---|
| P0 | 上游 OSS 基线 | 版本、树校验、差异与许可清单，Actions 原工程构建、原版截图、首屏可交互 |
| P1 | DeepSeek Bot 品牌与原版体验 | 原入口、原组件和原服务端连通，逐屏对照，原有 Bot、频道和设置可用 |
| P2 | 单 Key 聊天 | 原模型菜单、余额、思考、搜索、引用、附件、语音和自定义模型切换 |
| P3 | DSH 工作 | 从工程师会话提交修改，原卡片审批，同一原生界面接管，结果与文件回传 |
| P4 | 计算机、协作与自动化 | 三角色接力、并行子任务、权限撤销、定时和事件去重 |
| P5 | 双层插件生态 | 从空模板开发、审核、安装、绑定、执行、更新、回滚、移除全过程 |
| P6 | Pages 与自托管 | 无服务可聊天，配对后运行任务，关闭再恢复，撤销后拒绝旧设备 |
| P7 | 桌面发行和升级 | macOS arm64/x64、Windows x64、Linux x64，安装、启动、数据恢复、校验文件和签名状态 |

**第一轮先完成 P0 和 P1 的可运行提交。** 在同一迁移分支连续推进后续阶段。每轮记录提交、Actions、截图、真实接口及未验证项。测试失败追踪到原因并重跑。纯逻辑、模拟模型、真实 DSH、真实计费 API 和各平台实机验收分别记录，禁止相互替代。

## 5. 工程约束

- 本机全部临时文件、上游下载、工具缓存和日志放在仓库根的 `.tmp/`，保持 Git 忽略。禁止本机编译、构建、打包或生成容器镜像。使用 Actions 执行类型检查、上游测试、Vite、Playwright、Electron 安装包和 Docker 验证。
- 复用上游适用的测试和打包脚本，工作流限定最小权限。禁止直接启用上游部署、签名、反馈、遥测及更新服务。PR 使用无凭据夹具，真实渠道测试仅用获准凭据，报告不得包含密钥和个人路径。
- 每个阶段更新[验收记录](ACCEPTANCE.md)。默认分支切换前保留旧版可回退提交。需要核对运行行为时优先使用 REA 和 Craft Anything，UI 以锁定的原工程为准。
