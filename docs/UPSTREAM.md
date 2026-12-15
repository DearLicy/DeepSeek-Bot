# OpenMausBot OSS 导入凭据

DeepSeek Bot 的 React、状态、服务端、Electron 和 pnpm workspace 来自 [OpenMausBot v0.1.206](https://github.com/milind-soni/OpenMausBot/tree/7ba542e05ee533c97db254984ba2e2b185a483f3)。原许可证、上游声明和第三方许可保存在 [LICENSE](../LICENSE)、[LICENSING.md](../LICENSING.md)、[NOTICE](../NOTICE)、[third_party](../third_party/)。

| 对象 | Git SHA 或 SHA-256 |
|---|---|
| 上游 commit | `7ba542e05ee533c97db254984ba2e2b185a483f3` |
| 上游根 tree | `9aa839d25b21ae2ffc86debc25c10990e7ea3e24` |
| 上游 11,772 项 `git ls-tree -r -z` 的 SHA-256 | `fb721cef5fe1222b0111450c51f3285fc7e63b27f911ceae223976bec1bb529b` |
| 排除清单过滤后的 OSS tree | `8f672eceb7971f5d3986a27009cbedf6517e021f` |
| [首次导入提交](https://github.com/DearLicy/DeepSeek-Bot/commit/1826b45f8b677e16e48347989fbcc805e6cbddf8) | `1826b45f8b677e16e48347989fbcc805e6cbddf8` |
| 导入提交的根 tree | `10eb91614805b27a5f0f97cd76becfd5606fa89d` |
| [Actions 归档](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49531448794/artifacts/16873043466) ZIP 的 SHA-256 | `09c2434863157f35fdc160279ec9e8f3048b685b9fc92232b386ac5343955510` |

[导入任务](https://github.com/DearLicy/DeepSeek-Bot/actions/runs/49531448794/job/152496518351) 在独立 checkout 中验证清单、文件模式和树对象，生成 OSS tar、文件清单、差异报告和校验文件，然后以父提交 `5eb49c7` 快进迁移分支。归档由 GitHub 保留 30 天。到期仍可用导入提交、[排除清单](../migration/excluded.json) 和 [验证脚本](../migration/verify.py) 重算清单。仅临时导入任务需要写权限，后续验证只读。

保留的 11,730 个文件中，除了 `.gitignore` 增补本项目的忽略规则，导入时的路径、内容和模式均与上游相同。附加文件只有 v2 计划书、验收记录、来源锁、排除清单、导入脚本、登录前首屏测试和导入工作流。上游的 26 个可执行文件逐项按模式核对，该版本没有符号链接和子模块。

| 排除项 | 原因 |
|---|---|
| `enterprise/` | 上游独立企业许可，OSS 服务按原逻辑报告版本及权限 |
| `.github/` | 隔离上游工作流、维护者、发布、赞助和工单设置 |
| `.well-known/funding-manifest-urls` | 上游赞助路由 |
| `.claude/`、`AGENTS.md` | 避免将上游的开发工具和发布操作应用到本项目 |

## 回退与数据

`main` 迁移起点为 `2a8893c`。本地 `archive/chat-demo-prototype` 保存 `b9c083a`，`archive/chat-demo-handoff-v2` 保存包含 4 份后来修订文档的 `45a2808`，两个快照中的原型实现完全相同。它们只保存在本机，不对外发布。用 `git diff --stat archive/chat-demo-prototype archive/chat-demo-handoff-v2` 核对。旧 Pages 保留原部署，迁移分支的验证不写 Pages、桌面发布渠道或镜像仓库。

原型客户端、服务端和独立桌面壳在导入提交中移除。历史里的 Chat Demo 只用作协议参考。上游品牌仅用于来源说明、源码基准和隔离对照。发行版本应使用独立应用标识、数据目录、图标、协议和发布渠道。
