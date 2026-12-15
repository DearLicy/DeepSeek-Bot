# DeepSeek Bot 插件开发

声明式插件用一份 JSON 文件描述草稿、表单和其他可预览的操作。浏览器、桌面与自托管服务共用 [SDK](./index.ts) 和 [清单规范](./plugin.schema.json)。SDK 不要求访问 Node、应用状态、文件、执行器或模型密钥。

## 从交接清单开始

[交接示例](../../examples/plugins/handover.json) 有一条命令，配有当次表单、预设、文本卡片和每日触发器。下列代码在仓库根目录使用 Node.js 24 读取示例。前端可将用户选取的文件内容传给同一个 `parsePlugin` 函数。

```js
import { readFile } from 'node:fs/promises'
import {
  change, installFrom, parsePlugin, permissionsFor, previewCommand, supportsPlatform,
} from './packages/plugin-sdk/index.ts'

const plugin = parsePlugin(await readFile('examples/plugins/handover.json', 'utf8'))
if (!supportsPlatform(plugin, 'pages')) throw new Error('不支持网页')
console.log(plugin.author, plugin.version, permissionsFor(plugin))

// 此处只在内存中预览。宿主在用户确认权限和范围之后保存安装记录。
const items = installFrom([], plugin, undefined, { bot: 'demo' })
const [row] = change(items, plugin.id, { audience: '新同事' })
const preset = plugin.presets[0]
const preview = previewCommand(row, preset.command, preset.values)
console.log(preview.text)
```

从空模板开始可用 `node tools/plugin.mjs init my-helper --out .tmp/my-helper.json`。编辑后使用 `node tools/plugin.mjs dev .tmp/my-helper.json --once` 查看默认草稿。更多开发、升级和社区发布步骤见[社区贡献说明](../../marketplace/README.md)。

## 编写格式 2 清单

一份清单最多 64 KiB，采用 UTF-8 编码。标识以小写字母开头，最多 40 位，仅使用小写字母、数字和短横线。版本使用 `主版本.次版本.修订号`，每段最多 6 位，无多余前导零。发布记录中的标识、作者和原始字节需要保留。禁止写入凭据、用户私有数据或可执行代码。设置和表单会出现在预览、草稿或安装记录中，不能用于收集密钥、密码及令牌。词元数量和预算可照常声明。

- `format` 填 2。必填字段还有 `id`、`name`、`author`、`description`、`version`、`commands`、`permissions` 和 `platforms`。
- `platforms` 可包含 `desktop`、`server` 和 `pages`。具体操作仍取决于当前宿主和已授权能力。纯网页中的工作草稿需交给已配对的服务执行。
- `commands` 包含 1 至 8 条命令。每条指定 `label`、`target` 和 `template`。可选 `slash` 使用不带斜杠的英文标识，避开原生保留命令。所有 `command` 引用均从 0 开始计数。
- `settings` 保存配置，`commands[].form` 接收当次输入。字段使用 `key`、`label`、`initial`，可选的 `choices` 需要包含默认值。模板和步骤通过 `{{key}}` 引用，不递归替换。预设 `presets` 只给所选命令的表单填值。展开后的整篇草稿最多 16000 个 UTF-16 码元。
- 格式 1 继续支持基础命令、步骤、设置、依赖和团队。宿主按内容推导权限。若要使用新增声明、表单或快捷命令，请升级到格式 2。
- JSON Schema 可用于编辑器提示和结构检查。SDK 补充校验重复键、权限匹配、引用、敏感内容、依赖、字节数和渲染长度。未知声明会被拒绝。

| 权限 | 对应声明 | 确认后的作用 |
| --- | --- | --- |
| `draft` | `target: "draft"` | 准备聊天草稿 |
| `work` | `target: "work"` | 准备工作草稿 |
| `workflow` | `steps` | 展开有序步骤并写入草稿 |
| `card` | `cards` | 展示纯文本和可选命令入口 |
| `theme` | `theme` | 提供浅色、深色或跟随系统方案和可选六位十六进制主题色 |
| `trigger` | `triggers` | 向宿主提供每日时间或命名事件和对应命令 |
| `team` | `team` | 预览 1 至 8 个长期成员及职责，由宿主另行确认导入 |

`permissions` 必须恰好覆盖全部声明。SDK 生成预览，不发送消息、执行工具、注册后台任务或创建成员。触发器通过宿主的日程与授权流程启用。长期团队成员和任务中临时分派的子智能体分别计数。

## 维护安装记录

1. 用 `restore` 读入 JSON 安装记录，校验完整依赖图、来源、启用范围、旧版本快照与配置。一个列表最多保存 64 个插件。损坏时保留原始数据，避免用空列表覆盖。
2. 用 `installFrom` 传入清单、已验证的来源以及 Bot 与工作区范围。外部文件必须拒绝 `isBuiltin(id)` 保留标识。内置插件仅从 `catalog` 选取。安装、更新和回滚都应展示权限、来源、版本和作用域，确认后再持久化。
3. `requires` 指定依赖的 `id` 和 `minVersion`。依赖的启用范围需要覆盖使用它的插件。系统拒绝循环依赖、重叠范围中的同名快捷命令和任一方声明的 `conflicts`。可用 `setScope` 修改范围，用 `enabledFor` 和 `supportsPlatform` 检查当前操作及其依赖。
4. `change` 支持配置补丁及 `enable`、`disable`、`remove`。更新沿用启用状态、作用域和同名配置。重命名或修改选项可写 `"migrations": [{"from":"reader","to":"audience","values":{"同事":"项目成员"}}]`。无法映射到合法选项时更新失败，旧配置保留。
5. `pin` 锁定或解锁版本。`rollback` 恢复上次升级前的清单、配置和来源，只保留一份旧版快照。回滚仍需满足当前依赖约束。卸载不会删除已经导入的团队或发出的消息。

## 目录与来源

使用 `normalizeSources` 最多记录 8 个 HTTPS 索引地址。每份索引最多 512 KiB，最多收录 500 个版本。索引不应带凭据、查询或片段。由浏览器下载时，源需要允许相应的跨域请求。服务端应注入宿主限制出站访问的请求器。

先调用 `fetchIndex` 选择精确版本，核对用户确认的来源、版本和摘要，再用 `fetchRelease` 下载。SDK 要求相对路径、禁止重定向、省略凭据，并校验原始字节数、SHA-256 和五项元数据。已持有字节时可调用 `verifyRelease`。只有验收成功后，宿主才能把 `{ index, sha256 }` 传给 `installFrom`。摘要能判断文件是否改变，作者身份和具体内容仍需审核。

## DSH 与 MCP 原生示例

[DSH 示例](./examples/dsh-text-tools/) 通过 `dsh.bundle.patch` 和 Cordis 注册 `measure_text`，面向 `0.3.0-rc.2`。它的[统计函数](./examples/dsh-text-tools/metrics.mjs) 计算 Unicode 码点数、UTF-8 字节数和行数，不访问网络和磁盘。

[MCP 示例](./examples/mcp-text.mjs) 通过标准输入输出提供同一个工具，支持初始化、心跳、列出工具和调用。[配置样例](./examples/mcp.yml) 中的路径为宿主部署时替换的占位值。两个示例仅在授权的原生宿主中运行，由应用管理连接和模型。声明式社区目录只接收 JSON 清单。

## 验证与来源

GitHub Actions 在项目依赖安装完成后执行 `node --test packages/plugin-sdk/*.test.mjs`。测试覆盖两种格式、公开规范、内置模板、远程目录夹具、CLI、升降级约束与 MCP 协议。原生 DSH 安装和实际工具调用需要独立的宿主集成验收。

格式 1 的规则、目录清单、原生示例和部分测试取自交接快照 `45a28084f2b2b6b25c4b97241b2abe313bb9a3c3`。当前 SDK 由上游应用和服务端直接调用。
