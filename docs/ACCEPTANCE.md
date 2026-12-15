# OpenMausBot 二开验收记录

[计划书 v2](PROJECT_PLAN.md) · [GitHub Actions](https://github.com/DearLicy/DeepSeek-Bot/actions)

| 阶段 | 可复核的验收证据 | 状态 |
|---|---|---|
| P0 原工程 | 上游 Git 树、导入差异、许可证、Actions、原版截图 | [已通过](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49533776676) · [导入清单](UPSTREAM.md) |
| P1 体验 | 入口、侧栏、会话、菜单、频道、计算机逐屏比对 | [原生检查通过](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49543936314) · [78 组对照通过](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49543936278) |
| P2 原生能力 | 官方与自定义渠道、充值和赠金、搜索引用、语音 | [原生实测通过](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49549474673) · 计费接口与实机通话待验 |
| P3 DSH | 同一 Session 贯通审批、接管、文件和结果 | [真实引擎及视图通过](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49554076121) · 全链路复验中 |
| P4 协作 | 授权、记忆隔离、定时与多 Bot 交接 | 待验证 |
| P5 插件 | 社区分发、双层扩展、依赖和回滚 | 待验证 |
| P6 Web | 静态聊天、HTTPS 配对、撤销和重连 | 待验证 |
| P7 发行 | 完整平台矩阵、迁移和恢复 | 待验证 |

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

## 旧原型证据

[旧 Pages 工作流](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49527268825) 通过了旧 Chat Demo 预览的构建和部署。[旧工作服务验证](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49527839090) 验证了镜像、真实 DSH 启动和调度读取。这些记录只用于迁移参考，不计入上表。
