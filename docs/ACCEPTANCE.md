# OpenMausBot 二开验收记录

[计划书 v2](PROJECT_PLAN.md) · [GitHub Actions](https://github.com/DearLicy/DeepSeek-Bot/actions)

| 阶段 | 可复核的验收证据 | 状态 |
|---|---|---|
| P0 原工程 | 上游 Git 树、导入差异、许可证、Actions、原版截图 | [已通过](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49533776676) · [导入清单](UPSTREAM.md) |
| P1 体验 | 入口、侧栏、会话、菜单、频道、计算机逐屏比对 | [原生检查通过](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49543936314) · [78 组对照通过](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49543936278) |
| P2 原生能力 | 官方与自定义渠道、充值和赠金、搜索引用、语音 | [原生实测通过](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49549474673) · 计费接口与实机通话待验 |
| P3 DSH | 同一 Session 贯通审批、接管、文件和结果 | [Linux 端到端通过](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49568104744) · 模型响应使用夹具 |
| P4 协作 | 授权、记忆隔离、定时与多 Bot 交接 | [协作通过](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49568104726) · 系统授权待实机确认 |
| P5 插件 | 社区分发、双层扩展、依赖和回滚 | [开发及目录通过](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49568104789) · [原生安装与浏览器通过](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49568104744) |
| P6 Web | 静态聊天、HTTPS 配对、撤销和重连 | [纯网页、旧版迁移通过](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49575845188/job/152653526291) · [双站配对已通过](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49578967499) · 容器复验中 |
| P7 发行 | 完整平台矩阵、迁移和恢复 | [四平台安装复验中](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49578967422) |

## P0 验证

- [首轮导入检查](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49531220761) 的差异比对命令传参失败，未推送导入。拆开 Git 选项后重跑。
- [导入及原版构建](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49531448794) 的导入任务通过，原生服务在健康和版本接口均正常。类型检查、原版 19 项测试、Vite 构建成功。第一版浏览器检查未完成配对，停在登录页，整次工作流失败。修正测试后通过隔离服务的单次配对码登录。
- 旧站首页在迁移前返回 HTTP 200，版本为 0.1.4。未切换 Pages 发布源。

- [6bb3226 原版回归](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49533776676) 全部通过。Chromium 141 通过一次性码实际配对，验证 /api/bots 和 /api/config 均为 200，46 次成功 API 请求，未记录页面异常或 5xx。已人工查看 1280×778 的欢迎页、侧栏主页和 Bot 菜单，焦点及菜单开关断言通过。[下载原版截图、脱敏 DOM 与 first.json](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49533776676/artifacts/16876497484)，归档 SHA-256 为 `4f694b620708c48608209878d27411c4948f5bcf5e7de6cffdc7931054880f86`。

## P1 对照办法

用导入提交和当前分支分别构建同一份原版入口，以固定浏览器时钟和同一批脚本数据进行对照。每组记录配对、首启、主页、侧栏及折叠、编辑、模型菜单、计算机、应用、设置、频道、长对话、审批。截图与 DOM 由 Chromium 从运行中的服务采集。对话及审批使用上游模拟引擎，独立于真实 DSH 和官方计费验证。

[第一次逐屏预演](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49534743657) 遇到 runner 容器目录清理权限错误。已采用原工程的 noHostContainerEnv，在临时目录清理前写入诊断。当前状态以工作流和后续复核记录为准。

[品牌版 81c1eac](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49536371870) 的原生 CI 和桌面身份测试通过。已查看 [Chromium 实测证据](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49536371870/artifacts/16877084018)，原生欢迎页、主页、菜单交互正常，遥测默认未勾选。侧栏显示长名称被截断，默认助手短名改为 DeepSeek，应用名仍是 DeepSeek Bot。[Actions 生成的图标](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49536371870/artifacts/16878510007) 已校验并回存。

两轮对照预演分别定位到 [普通 Bot 写入内置欢迎状态被拒绝](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49535501256) 和 [模拟审批未出现](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49536371814)。这两次运行不计入逐屏通过。

[82f58c7 的 Linux Electron 窗口检查](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49537583831/job/152517878348) 在 Xvfb 中实际启动 Electron 43.8.13 和原服务端，验证独立用户目录、预加载桥、页面隔离、配对和 Bot 选择。[下载窗口和浏览器截图](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49537583831/artifacts/16878172334)。同次身份检查中，systemd 服务测试仍期望单词外的引号，已依照原 quoteSystemd 契约修正。此证据不包含安装包验收。

### 首轮逐屏记录

[293efc5 原生检查](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49540203337) 完成类型检查、原生服务、浏览器、Linux Electron 实窗及身份测试。[下载原生窗口证据](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49540203337/artifacts/16879837544)。[鲸鱼图标资源](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49540203337/artifacts/16880007330) 经 SHA-256 核对后保存至 caa79d4。

[首次对照工作流](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49540203332) 通过，覆盖三种尺寸、两种主题的 78 对截图及 DOM。见[逐项复核](SCREEN_REVIEW.md)和[完整对照及差异图](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49540203332/artifacts/16879129719)，压缩档 SHA-256 为 `e1fc9ff8202d74fd422b86be51c0fcf62b0ff238dae707c7d82c9f711c844901`。五组首启与主页沿用了同一会话，已拆分数据目录并增加首启对话框与主页输入框断言。独立复验结果另记。

### 中文与动画复验

- [d82ae29 的浏览器与 Linux Electron](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49542876724/job/152536420765) 在英文操作系统环境中均使用 `zh-CN`。已查看[未遮盖头像的原生截图](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49542876724/artifacts/16880692918)。浏览器收到 86 次成功接口响应，切换极光渐变后刷新可见三色预设。验证了头部在移动鼠标时有动画，未逐一验证每个动作。同轮两处旧断言未更新，导致整次工作流失败。
- [8685da0 重新采集的 78 对实测截图](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49543085623/artifacts/16882020741) 已校验，SHA-256 为 `9ef762469b6b031860a8cec014c316020b3f3c4963458225a14df8d06a5aa243`。三种尺寸、两种主题的首次连接与空闲主页都不再重复。两版 78 组页面宽度、滚动宽度、焦点元素类型、弹窗数和动态遮盖数全部对应。最大变化 2.4128% 在设置页，另有中文补齐、角色和色板变化。手机审批现为中文。上游首启推荐入口和未连接提示将在 P2 接入默认渠道时替换。
- 修正助手短名与桌面语言断言后，[662a594 原生回归](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49543936314) 与[完整逐屏对照](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49543936278) 均通过。桌面单元测试 167 项通过，身份和控件套件 939 项通过、7 项跳过，另有原生类型检查、构建、配对、浏览器、Electron 实窗和词典校验。此阶段使用模拟模型，未连接计费账户，也未替换 Pages。

### 用户补充范围

使用 DeepSeek 鲸鱼应用图标，默认助手改成原创 SVG 动画角色，保留原头像设置并提供更多颜色与渐变。界面固定简体中文。工作引擎仅保留 Codex、Claude Code、DSH，宿主负责安装和模型连接。聊天渠道默认 DeepSeek 官方，保留用户选定的自定义模型。分工规模支持 4 至 128 个子任务，并发受宿主当前可用容量约束。

## P2 单一密钥与原生聊天

- `a4e6b07` 至 `2bc6768` 直接扩展上游驱动、配置、语音、队列及 React 组件。[官方与自定义模型回归](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49549474477)、[应用构建与桌面启动](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49549474673)和[三种尺寸逐屏对照](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49549474484)均已通过。前一轮曾发现队列夹具写入旧目录、首启断言和测试属性类型失配，已修复复验。
- 实际 Chromium 141 与原版服务端完成一次性配对，欢迎页保存一枚模拟密钥，选中官方默认模型。核对充值、赠金、手动与前台刷新，切换高强度思考及搜索，查看分片、折叠思考、引用、刷新恢复、附件上传与删除，停止时模拟厂商收到取消信号。12 项检查全部通过，页面与服务端错误计数均为零。
- [八组截图、页面和报告](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49549474673/artifacts/16885560362)已校验，压缩档 SHA-256 为 `a66202b847b951d2013300451e3ebc1d04d04b107f0322fcc7a1a92cad05e059`。已查看 `official/balance.png` 与 `official/answer.png`。截图余额和答复都是夹具数据。
- [单密钥语音、渠道发现与误填阻断](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49550568139)使用模拟接口。真实计费、长时间通话、实际麦克风和任意第三方部署的兼容性未验收。

## P3 内置引擎

`ebfdd0f` 在 Linux 空路径、无个人登录的环境下[实际安装并启动](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49550568283/job/152563387584)锁定的 Codex、Claude Code 和 DSH。独立安装与交互测试通过。同一轮 DSH 原生会话测试在选择模型时出现 `session/model-unavailable`，会话全流程仍待复验。

### 模型接管、原生会话与审批

- [真实 Codex 和 Claude Code](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49551350917/job/152566208243)在 Linux 上分别启动并完成两轮，第二轮更换回环端口与临时令牌。原生会话编号和上下文连续，验证使用程序选择的模型，未读取个人登录。厂商用模拟服务。
- DSH 的内置模型名和额外厂商补丁已修正。首次复验通过了原生会话，另一个兼容配置启动失败。后续[真实 DSH 复验](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49554614005/job/152577692516)覆盖兼容渠道和官方动态模型、同一请求去重、第二个客户端独立查看、追问、取消、冷恢复、提问及拒绝和一次性批准插件清单查询。两个已授权客户端只接受一次有效应答。模型响应均为夹具。
- [913db7c 工作流](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49553153659)修复了新建会话的测试时序问题，桌面视图断言通过，图片缺少中文字形。安装中文字体后，[1624264 宽窄实窗](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49554076121/artifacts/16885263674)已查看，压缩档 SHA-256 为 `e9016d4742465721735fa4d22290a9e08bb5cdf1b9d602ea0d2bbe2b3ece55cc`。隐藏后原工作继续，重开仍是“工程师”，未重复提交。
- `1624264` 接通原生输入框、工作目录确认、队列、事件总线和工作区查看授权。88 个服务端测试与 248 个前端用例通过。修复一处遗漏的默认权限参数后，[dfc90f8 原生构建](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49554613888)、[官方聊天](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49554613916)和[逐屏对照](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49554613965)均通过。以上证据未替代从工程师输入框到原生审批再到文件交付的全链路验收。

### 从提交工作到交付

- [工程师工作实测](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49561041025/artifacts/16892910134)包含 11 步和 7 张截图，已校验归档 SHA-256 为 `2075da783d9f77a89032f0ef81f06ce6e2c046c0ee7182dd05c63a01c28591bb`。使用原服务端和 Chromium，在原输入框确认目标目录，真实 DSH 先请求一次批准。在聊天批准后实际写入并交付 `handoff.md`，刷新后同一会话可继续追问和中断。切换 Codex、Claude Code 再回到聊天，各引擎使用相同的程序模型，历史隔离。模型请求由回环服务应答。
- 桌面简洁模式曾因右边缘手势与子视图相交而看不到接管内容。`b119a82` 为热区留出间距，增加系统桌面截图、窗口可见性、坐标、像素检查。[0e7b955 全链路](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49568104744)通过，[实窗审批和追问](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49568104744/artifacts/16894891211)共 12 步，先在 DSH 处理请求，原卡片随即关闭，未再次写文件。普通渲染器领取回环登录地址返回 404。
- [2c74314 桌面复验](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49575845179/artifacts/16897657575)已查看 `resume.png`，右侧原生会话保留文件和中文追问，已消除每条用户气泡中重复的时间和历史。归档 SHA-256 为 `63bac480c77c38581ddc282559b2543a1def86ff8a163511db3df7cbcd675ae5`。此轮工作流里新增的远程只读预览未通过，单列于 P6。实窗证据来自 Linux Xvfb，安装包另验。

## P4 协作、记忆、自动化和计算机权限

- [真实 DSH 批量分工](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49564288801/job/152612130115)中，4 项按并发 2 执行，128 项按默认并发上限 8 分批执行，子任务各有独立标识与结果。冷启动恢复未重复派发，取消后仍等待的两项没有启动。模型响应来自夹具。此处的 128 指任务数量。
- [原生协作与自动化](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49568104726)覆盖三角色交接、队友权限、原版日程、暂停、事件重送去重、四类记忆及频道授权。[官方聊天驱动](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49568104558)使用模拟响应验证每次转交都须明确确认。自定义渠道保留用户原文与上下文，后续请求不再携带之前召回的记忆。
- [计算机权限与工作契约](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49564288801/job/152612130611)覆盖独立授权、撤销与不支持的平台。真实 DSH 在未授权时拒绝执行计算机控制指令。未在用户的 macOS 或 Windows 上授权辅助功能或屏幕录制，未执行用户设备操作。

## P5 原生和声明式扩展

- [开发工具和社区索引](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49568104789)覆盖从模板初始化、格式与权限校验、预审、打包目录和安装回滚。浏览器双窗口测试使用真实 Chromium 和 IndexedDB，模拟远端 HTTPS 源，检验版本冲突、同一预览只确认一次、切换配对作废、目录请求无凭据。[发布说明](../marketplace/README.md)包含社区提交步骤。
- [原版应用扩展目录](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49568104744/artifacts/16894731315)实测 12 个内置扩展、3 套团队、29 个 DSH 模块。真实 Chromium 内从应用面板安装示例，绑定工作区、配置、停用、锁定、取消预览、确认后写入草稿、从斜线菜单重新打开、升级迁移、回滚和卸载。16 次请求无错误，浏览器验收未更改原生包。已查看 `directory.png`，归档 SHA-256 为 `ddaa786446610fa2c96d5439deeb45fabe3c6dbd9b0beebeb369bcc95bea702f`。
- [真实 DSH 和受管包管理器](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49568104744/job/152625809628)完成原生示例安装、启停、工具调用、升级、回滚和卸载。模拟 npm 发布元数据和模型响应，未向外发布包。官方可选的原生子智能体扩展可能使用自身账号设置，应用内的三款工作引擎直接接管程序所选模型，使用它们无需安装这些可选扩展。

## P6 网页与个人服务

- [旧站与网页实测](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49572889588/artifacts/16895799264)核对现有 Pages 首页及刷新都显示 `0.1.4`。同一轮在静态服务器的 `/DeepSeek-Bot/` 路径跑新版原应用，16 项通过，检查中文首屏、余额、思考、搜索引用、附件、停止、扩展安装、设置与关闭标签页后的保存边界，含 390 × 844 窄屏。纯网页默认仅在当前标签页保存密钥，可以主动记住和撤销。使用隔离的 HTTPS 模拟官方服务，未测试实际账户和实际渠道的跨域策略。
- [旧版数据迁移](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49575845188/artifacts/16897547205)使用 `2a8893c` 的真实导出代码及合成会话生成 ZIP，校验旧版浏览器数据库只读查找、主动预览和取消、选定导入、分支与图片、重复跳过、备份下载、撤销和恢复。未读取个人数据。归档 SHA-256 为 `7d50c0feea2258b4f06fb2ab5750de6579b85ac3e555eca704cfc770469787ee`。单份归档限 64 MiB，单张图片限 10 MiB。旧文件只有元数据时保留名称和大小。
- [网页与宿主回归](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49576973198/job/152657572756)通过 327 项网页与组件测试、255 项配对与授权测试和 14 项迁移测试。连续发送改为复用同一把浏览器锁，轮换密钥后不会向新渠道提交旧账号已排队的内容。
- [首次关页续做](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49575845188/artifacts/16897328529)在两个独立 HTTPS 站点和原后端验证单次短码、来源与会话限制、真实审批、全部关闭后继续写入工作区、重开后看到结果。首次使用提示阻挡了追问，后续撤销尚待完整复验。首次远程只读查看未得到有效画面。自托管请参阅[部署和备份说明](SELF_HOST.md)。
- 修正预检拦截和重开时的首次使用提示后，[b2d8572 网页及配对全流程](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49578967499)通过。两个 HTTPS 站点交换一次短码，浏览器实际发出 129 次预检，两条事件流均正常关闭。真实 DSH 在全数关页后完成文件交付，重开后对同一会话追问。撤销后的会话、快照、事件和发言均返回 401，静态站 API 请求和跨站 Cookie 均为零。[截图及报告](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49578967499/artifacts/16897494341)归档 SHA-256 为 `65c6fbe68767194de8aba9a37e079e1d53cac905253fa5640f4ac46cfc51d69a`。此设备未授权远程画面，访问被拒绝。另有[完整逐屏对照](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49578967589)及[原生构建](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49578967551)通过。
- 正式 Pages 环境仅允许从 `main` 发布。迁移分支仅上传已通过校验的静态资源，保留原有站点和发布限制。新版正式地址待切换后复验。

## P7 桌面发行

- `dd37c00` 首次提交四平台安装矩阵。Linux、Windows 均在原打包钩子检查内置引擎文件时中止，未发布失败包。后续采用复制时排除安装配置、复制后重新检查的方式。
- 工作流按安装包计算 SHA-256，在临时托管设备实际安装，分开记录应用、安装程序的签名核验结果。未配置发行证书、Apple 公证或上游自动更新。构建通过、系统安装、中文实窗、重启恢复、安装包和签名结果分别核验。

## 旧原型证据

[旧 Pages 工作流](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49527268825) 通过了旧 Chat Demo 预览的构建和部署。[旧工作服务验证](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49527839090) 验证了镜像、真实 DSH 启动和调度读取。这些记录只用于迁移参考，不计入上表。
