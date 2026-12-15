# 历史原型架构

> 以下仅描述旧原型。当前开发依据为 [OpenMausBot 二次开发计划书 v2](PROJECT_PLAN.md)。

DeepSeek Bot 将 Bot 身份、对话、模型连接、工作运行时与插件目录分开。Web Chat Demo 来自 DeepSeek 官方开源样例，保留 DeepSeek Messages API、搜索、思考、文件和语音请求链路。桌面工作端由 DeepSeek Harness 提供，并将用户的项目目录作为工作区。

## 应用入口

- `apps/pages` 是静态聊天应用，不持有服务器凭证。DeepSeek Key 和模型供应商 Key 保存在当前站点的浏览器配置中。对话和附件沿用 Chat Demo 的本机 IndexedDB。
- `apps/pages/src/bot` 管理 Bot 配置、独立聊天归属、工作任务表单，以及桌面和纯网页的工作区入口。
- `apps/pages/src/plugins` 管理跨 Bot 插件元数据、偏好、目录与快捷草稿。安装的数据声明 Bot 行为、命令、配置和扩展槽，不在 WebView 中运行外部 JavaScript。
- `apps/desktop` 作为 Electron 主进程与 DSH Host 桥接层。Key、DSH 登录 URL 与原生工作区能力只允许在主进程处理，渲染进程只接收任务状态与工作表单结果。

## 数据和信任边界

默认只调用 DeepSeek 官方 API。OpenAI-compatible 供应商可自选模型，第三方供应商的 Key 独立保存，不共享 DeepSeek Key。切换供应商只影响后续对话。

官网 API Key 只向 DeepSeek 官方 API 发送。语音、账户余额、DeepSeek 特有搜索与授权能力在自定义服务商模式下不调用。每条对话保存其 Bot 归属，避免切换侧栏 Bot 后误用别的历史会话设定。

Harness 原生 UI 负责处理 Computer Use、工具、子智能体、审批和插件市场状态。当前网页模式打开用户提供的 Harness 地址并提供可复制的工作草稿，桌面模式由主进程维护本机 Host 进程。

## 上游来源

固定上游版本和许可证说明在 `NOTICE` 和 `apps/pages/LICENSE`。来自 OpenMausBot 的部分是交互布局和明暗配色的适配，不包含其专有企业代码或吉祥物。
