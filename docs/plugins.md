# DeepSeek Bot 插件

Bot 插件是可导入的 JSON 清单。插件提供可配置的提示模板，用户点击快捷命令后，页面把文本交给聊天草稿或工作草稿回调。草稿可检查和修改后再使用。插件自身不会发送消息、执行 Harness 操作或运行任意代码。

插件中心负责发现内置清单、导入和导出 JSON、安装、升级、启停、设置及依赖管理。Harness 原生插件市场属于另一套运行时能力，本功能不会安装或调用原生 Harness 插件。

## 安全与分发

- 插件清单只接受已知字段，最大 64 KiB。未知字段、格式错误、过长字段、双向文本控制符及未定义的模板变量都会被拒绝。
- 插件没有 JavaScript 入口，也没有网络、文件系统、环境变量、进程或应用对象访问能力。清单内的命令只能产生 `draft` 或 `work` 草稿。
- `author` 是作者在清单中的自述，不是签名或身份认证。安装前应核对清单来源、作者声明和全部模板。
- 清单可作为单个 JSON 文件分发。目录索引记录每个清单的相对路径、版本、字节数和 SHA-256，便于列目录与检测意外变动。索引不提供签名，也不能单独证明来源可信。
- 插件状态保存在浏览器本地存储 `deepseek-bot:plugins:v1`，清单总量限制为 4 MiB。损坏或无法读取的数据会显示错误，不会被一次插件操作覆盖。不同窗口检测到已保存清单变化时，会刷新数据并要求用户重试。

## 清单格式

最小清单如下。可省略 `settings` 和 `requires)，每个插件必须至少有一条命令。

```json
{
  "format": 1,
  "id": "hello-draft",
  "name": "草稿助手",
  "version": "1.0.0",
  "description": "生成一个可编辑的聊天草稿。",
  "author": "示例作者",
  "settings": [
    { "key": "tone", "label": "语气", "initial": "简洁自然" }
  ],
  "commands": [
    {
      "label": "整理内容",
      "target": "draft",
      "template": "请用{{tone}}的语气整理以下内容。\n\n"
    }
  ]
}
```

规则摘要：

- `format` 当前为数字 `1`。
- `id`、设置项 `key` 使用小写字母开头，后续可含小写字母、数字和短横线，长度最多 40 位。
- `version` 和依赖的 `minVersion` 使用三段数字版本，例如 `1.2.3`。更新必须比已安装版本新。
- 名称最多 40 字，简介最多 240 字，作者最多 60 字。设置最多 8 项，每个插件最多 8 条命令和 8 个依赖。
- 设置项默认值最多 128 字，模板最多 2000 字。模板变量写作 `{{key}}`，只能引用本插件声明过的设置项。
- `target` 只能是 `draft` 或 `work`。两个目标分别送到 `onDraft(text)` 和 `onWork(text)`。
- 清单中不能有未定义字段。模板是普通文本，不支持脚本、条件语法或外部资源。

可运行的周报样例位于 `examples/plugins/weekly-review.json`。同目录的 `weekly-review-1.1.json` 展示了更高版本和新增设置项，可在独立目录中演示升级。

## 依赖、安装与升级

使用 `requires` 声明插件依赖：

```json
"requires": [
  { "id": "hello-draft", "minVersion": "1.0.0" }
]
```

安装时要求每个依赖已安装且版本满足下限。启用的插件还要求依赖处于启用状态。循环依赖、重复依赖、自身依赖和重复插件 ID 会被拒绝。停用被启用的依赖前，应先停用依赖它的启用插件。卸载前应先卸载所有引用该插件的插件，即使引用方已停用。

升级必须保持插件 ID 和作者声明，并提高版本号。设置中 ID 未变的值会保留，新设置采用其默认值，已移除设置会被丢弃。导入升级会先展示版本和指令供用户确认，校验失败的更新不会写入。

## 开发 CLI

工具使用 Node.js 24+ 内置 TypeScript 清理能力和项目校验器，不需要安装依赖：

```sh
node tools/plugin.mjs init hello-draft
node tools/plugin.mjs check examples/plugins
node tools/plugin.mjs check path/to/my-plugin.json
node tools/plugin.mjs index path/to/plugin-directory --out path/to/plugin-directory/index.json
```

`init` 默认在 `examples/plugins/<id>.json` 创建脚手架文件。目标已存在时不会覆盖。也可以用 `--out` 选择路径。创建后编辑字段与模板，再运行 `check`。

`check` 接受一个 JSON 清单或目录，递归校验其中的 JSON 文件。生成的 `index.json` 被跳过。命令只报告检查结果，不修复输入文件。

`index` 校验目录内的清单，并生成相对路径、插件元信息和 SHA-256 索引。可发布同一插件的多个不同版本，不能重复发布相同的 `id` 和 `version`。索引默认输出到标准输出，使用 `--out` 将其写入文件。目录发布时保留索引中引用的 JSON 原文件。

## 测试

纯 Node.js 测试不需要 React、安装包或构建步骤：

```sh
node --test apps/pages/src/plugins/*.test.mjs
```

测试涵盖清单校验、依赖图、升级保留设置、启停与卸载、损坏存储保护、跨窗口冲突处理，以及 CLI 的脚手架、校验和索引输出。CLI 集成测试将临时文件放在仓库 `.tmp/` 下，并在结束时清理。
