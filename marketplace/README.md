# DeepSeek Bot 社区插件源

社区目录只收录声明式 Bot 插件。每个版本对应一份 UTF-8 JSON 清单，`index.json` 记录相对路径、字节数和 SHA-256 摘要。安装前核对来源、作者、版本、权限和草稿内容。摘要可以核对文件是否变化，作者身份和内容仍需人工审核。

## 编写与预览

在仓库根目录使用 Node.js 24。可以从 [交接清单](../examples/plugins/handover.json) 了解格式 2 的平台、权限、表单、预设、卡片、分步草稿和每日触发器，也可以参考 [每周复盘初版](../examples/plugins/weekly-review.json) 和 [更新版](../examples/plugins/weekly-review-1.1.json) 了解格式 1 的兼容方式。

```sh
node tools/plugin.mjs init my-helper --out .tmp/my-helper.json
node tools/plugin.mjs dev .tmp/my-helper.json --once
node tools/plugin.mjs check .tmp/my-helper.json
```

1. 填写作者、授权许可和用途。标识以小写字母开头，最多 40 位，只使用小写字母、数字和短横线。保留内置插件标识。
2. 在 `settings` 声明通用设置，在命令的 `form` 声明当次输入，通过 `{{key}}` 引用字段。预设和卡片的 `command` 从 0 开始计数。权限须与实际声明完全一致。
3. `dev` 省略 `--once` 时，保存清单即可刷新预览。它只展开默认值和有序步骤。发送草稿、启用触发器和导入团队均由宿主另行确认。
4. 保持清单小于或等于 64 KiB，使用 LF 换行。不要提交密钥、私人资料、脚本或未获授权的模板。原生工具和 MCP 服务需在独立的受信任宿主中接入。

## 提交社区版本

```sh
node tools/plugin.mjs publish .tmp/my-helper.json --out marketplace
node tools/plugin.mjs review marketplace
git status --short -- marketplace
```

`publish` 只在指定目录新增清单并更新本地索引。提交 `marketplace/releases/<标识>-<版本>.json` 和更新后的 `marketplace/index.json`，通过拉取请求送审。说明新增权限、依赖、适用平台和配置迁移方式，附一份不含私人信息的预览结果。

同一插件保留标识和作者，新版本号须高于已有版本。即使只改空白或换行，也请发布新版本。保留全部历史文件和路径，使已安装的版本仍可按摘要核对。合并与线上发布由维护者和 GitHub Actions 处理。

## 审核与验证

`check` 逐个校验清单。`test` 用当前目录和内置插件中的最新版本解析依赖，检查最低版本、适用平台、冲突和草稿展开。`install` 只向指定的开发注册表写入记录，升级保留上一版快照。`index` 默认将排序后的索引写到标准输出。

下列测试、打包和静态构建步骤在 GitHub Actions 中执行。构建目标须为空目录，输出只包含索引和发布清单。

```sh
node --test packages/plugin-sdk/cli.test.mjs
node tools/plugin.mjs test examples/plugins
node tools/plugin.mjs install examples/plugins/weekly-review.json --out .tmp/dev-profile.json
node tools/plugin.mjs install examples/plugins/weekly-review-1.1.json --out .tmp/dev-profile.json
node tools/plugin.mjs pack examples/plugins/handover.json --out .tmp/handover.json
node tools/plugin.mjs index marketplace --out .tmp/marketplace-index.json
cmp marketplace/index.json .tmp/marketplace-index.json
node tools/plugin.mjs build marketplace --out .tmp/plugin-market
node tools/plugin.mjs review .tmp/plugin-market
```

拉取请求还需检出目标分支的基线提交，由工作流把事件中的 `pull_request.base.sha` 传给 `BASE_SHA`。在仓库根目录执行下列命令，逐项比对基线文件和新增版本。提交历史不可用时审核会失败。审核人应核对新增版本列出的权限与 SHA-256，检查模板、授权和作者身份后再决定是否合并。

```sh
node tools/plugin.mjs review marketplace --base "$BASE_SHA"
```
