# DeepSeek Harness 桌面集成

DeepSeek Bot 将官方 `@deepseek-ai/dsh` 作为独立运行时启动，并在 Electron 主进程中持有其原生 Web 界面。集成通过官方 Web profile 的 Session Controller 和 Workspace Registry 提交任务、读取状态、停止轮次。审批、用户问题、子任务详情和插件市场仍由官方 Web UI 交互。

## 打包运行时

使用官方 `@deepseek-ai/dsh@0.3.0-rc.2`。上游要求 Node `^24.22.3 || >=26.13.1`，请由 CI 把适用于目标平台的 Node 运行时与 dsh 依赖一起打包。依赖安装示例如下。

```sh
npm install --prefix <staging>/dsh @deepseek-ai/dsh@0.3.0-rc.2 pnpm@11.28.5
```

将 `<staging>/dsh/node_modules` 整棵复制到 Electron `extraResources/dsh/node_modules`，保留 npm 生成的 `.bin`、平台原生模块和依赖树。`nodeBin` 指向所带的 Node 可执行文件，`dshBin` 指向 `extraResources/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`。同一平台和架构完成安装与打包，避免遗漏可选原生依赖。

将 `apps/desktop/harness-plugin.mjs` 复制到 `extraResources/dsh/harness-plugin.mjs`，启动时将其绝对路径传给 `pluginPath`。开发环境可省略 `pluginPath`，默认使用与 `harness.mjs` 同目录的插件文件。主进程无需导入官方 dsh 包。

## 主进程接口

```js
import { createHarnessHost } from './harness.mjs'

const host = createHarnessHost({
  home: absoluteHarnessHome,
  cwd: absoluteSelectedWorkspace,
  apiKey: deepSeekApiKey,
  nodeBin: absoluteBundledNode,
  dshBin: absoluteDshBin,
  pluginPath: absoluteHarnessPlugin, // 可省略
})

const { url } = await host.start()
// 仅由 Electron 主进程将 url 交给 WebContentsView.loadURL(url)
const task = await host.run({ text: '检查项目并修复测试失败', title: '修复测试' })
const state = await host.status(task.sessionId)
await host.stop(task.sessionId)
await host.close()
```

四个路径参数必须是绝对路径，工作区必须已存在。API Key 为非空字符串。一个 Host 实例固定绑定创建时的工作区与 Key。切换工作区或 Key 时先 `await oldHost.close()`，再创建新实例。`run()` 和状态、停止调用会在需要时自动启动 Web profile。

- `start()` 返回 `{ url }`。URL 是本机回环地址和一次性登录 token，只传给 Electron 主进程的 `WebContentsView`。不要把 URL 发给 renderer、写入应用日志或遥测。
- `run({ text, sessionId?, title?, model? })` 通过官方 API 新建或继续 Session，返回 `{ sessionId, requestId }`。不传 `sessionId` 会在已选工作区创建 Session。`title` 会设置 Session 标题。
- `model` 可省略以使用 Web profile 当前默认模型，可传模型名字符串（等同 `{ provider: 'deepseek-official', model }`），也可传 `{ provider, model, reasoningEffort? }`。自定义 provider 必须已在官方 dsh 配置中提供。
- `status(sessionId)` 返回 `{ running, active, pendingInput, queued, cursor }`。`queued` 是官方 Session 状态中的队列项目数，审批和问题类型来自上游 `pendingInput`。
- `stop(sessionId)` 返回 `{ accepted: true }`，请求官方 Agent 取消当前活动轮次。它不清除已排队输入。
- `close()` 幂等地停止 Web 进程并移除本次生成的 patch 文件。它保留 `home` 中的会话、插件和其他用户资料。

`requestId` 是官方 prompt API 的请求标识，不代表模型已完成。要查看进度、答复审批或问题、检查子任务、使用插件市场，使用嵌入的官方 Web UI。新 Session 会归属于已选工作区并出现在该 UI 的会话列表中。官方 Web 客户端自行管理当前选中的会话。

## Key 和进程隔离

在 [DeepSeek 开放平台](https://platform.deepseek.com/api_keys) 登录后创建 API Key，并由 Electron 主进程通过 `apiKey` 传入。Harness 不写入 Key 文件，也不会把 Key 放进 dsh 启动参数或生成的 patch。它只设置子进程的 `DEEPSEEK_API_KEY`，同时隔离 `DSH_HOME` 和 `DSH_AGENTS_HOME` 到传入的 `home`，并关闭遥测。运行命令的工具进程会继承 dsh 环境，请只对用户明确授权的工作区运行任务。

Harness 固定使用 `127.0.0.1` 和系统分配的端口，禁用 dsh 自动打开外部浏览器。它只接受含单个 token 参数的回环 HTTP 启动 URL。stdout/stderr 不向调用方提供，错误文本会过滤当前 Key 和 token 参数。

## 限制

- 不提供对话事件流、工具输出流或模型完成等待接口。状态以调用时官方快照为准。
- 此接口不自动切换 Web UI 当前会话。应用可用返回的 `sessionId` 引导用户在官方会话列表中打开任务。
- 当前轮次取消沿用官方 `SessionController.cancel()` 语义，不删除历史，也不丢弃队列。
- 模型、审批、安全策略、工具、插件管理及插件市场遵循打包版本的官方 dsh Web profile 行为。
- 更换 Key 或工作区需要销毁旧 Host 并重新启动。不要让多个 Host 并发共用同一个 `home`。

## 自检

```sh
node --test apps/desktop/harness.test.mjs
```
