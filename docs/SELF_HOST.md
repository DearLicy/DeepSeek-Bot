# 在个人服务器上运行 DeepSeek Bot

部署使用项目的原版 Vite 客户端、Node 服务、SQLite 数据库和受管工作引擎。服务器无需安装 Node 或三款命令行工具。DSH 随镜像提供。Codex、Claude Code 在程序中点击安装，首次下载需能访问 npm 公共仓库。三款工作引擎使用当前会话选择的模型。

## 取得已通过测试的镜像

准备一台自己管理的 Linux x86-64 主机，安装 Docker Engine、Docker Compose 2.24.4 或更新版本、Bash、gzip 和 GNU coreutils。HTTPS 配置使用 [Compose 的端口覆盖语法](https://docs.docker.com/reference/compose-file/merge/#replace-value)。

在仓库 Actions 的「自托管镜像与升级恢复」中选择成功构建，下载并解压 `deepseek-bot-linux-amd64`。在解压目录核对仓库和提交，校验镜像、配置和脚本，任一步失败都应停止。

```sh
sha256sum -c SHA256SUMS &&
docker load -i deepseek-bot.tar.gz &&
export DEEPSEEK_BOT_IMAGE="$(cut -d= -f2 image.env)" &&
docker compose -f compose.deepseek.yml up -d --no-build --pull never --wait &&
docker compose -f compose.deepseek.yml exec bot deepseek-bot pair
```

将最后一条命令显示的单次配对码输入 [本机服务](http://127.0.0.1:8080/) 的配对页。服务器在另一台电脑时可使用 SSH 本地转发，将本机的 `127.0.0.1:8080` 转到该服务器的 `127.0.0.1:8080`。不要将输出中的链接、二维码、配对码或屏幕录制发给他人。进入程序后在欢迎页填写官方密钥。自定义渠道使用该厂商的独立凭据。

常规提交不会向 GHCR 发布镜像。维护者只有在手动运行工作流时勾选发布选项，才会在验收完成后上传本次镜像。发布标签含提交号和运行编号。若采用 GHCR，复制工作流摘要中的 `ghcr.io/dearlicy/deepseek-bot@sha256:…` 完整引用作为 `DEEPSEEK_BOT_IMAGE`，执行 `docker pull "$DEEPSEEK_BOT_IMAGE"` 后再启动。密钥与设备令牌由应用管理，勿将它们填入 Compose 文件。

## 开启 HTTPS 和 Pages 配对

默认入口绑定 `127.0.0.1:8080`。应用只在容器内监听回环地址，网关通过 Unix 套接字转发，外部设备仍须配对。不要对外映射 8799 或 8800。网关与服务均使用非特权用户，容器不接触宿主 Docker 套接字。适合单人可信工作区。运行原生插件或批准工作前，请确认其来源及权限。

将域名指向该主机，并允许 HTTP 与 HTTPS 访问 80、443 端口。将示例域名换成自己的域名。Caddy 使用[自动 HTTPS](https://caddyserver.com/docs/automatic-https) 并将证书保存在单独的卷中。

```sh
export DEEPSEEK_BOT_HOST=bot.example.org
export DEEPSEEK_BOT_PAGES_ORIGIN=https://dearlicy.github.io
docker compose -f compose.deepseek.yml -f deploy/deepseek/https.yml up -d --pull never --wait
docker compose -f compose.deepseek.yml -f deploy/deepseek/https.yml exec bot deepseek-bot pair
```

1. 在自己的 HTTPS 域名下配对管理员浏览器。选中需要委托的会话，进入工作模式并确认服务端工作区。需要持久保存的项目请放在 `/data` 下的独立目录，例如 `/data/projects/demo`。
2. 在个人服务的「设置」中打开「设备」，生成该会话的一次性配对码。Pages 使用这份受限授权，管理员配对信息请留在个人服务。
3. 在 Pages 的「配对个人服务」中粘贴配对信息。只在自己控制的设备上选择记住配对。关闭浏览器后服务仍在运行。撤销设备时，在个人服务「设置」的「设备」列表中移除对应授权。
4. `DEEPSEEK_BOT_PAGES_ORIGIN` 仅填写一个 HTTPS 来源，不加仓库路径。浏览器以协议、主机和端口划分来源。若同一域名还托管其他人维护的网页，建议为受信任的 Pages 分配独立域名。
5. 网页预览 DSH 默认关闭。需要时在服务端明确设置 `DEEPSEEK_BOT_DSH_PREVIEW=1` 并重新执行启动命令，然后为单个设备授权。镜像包含 Chromium，保持其沙盒开启。宿主不支持安全启动浏览器时，请使用聊天中的工作记录。

## 备份、升级与恢复

以下命令在同一个解压目录执行。重开终端后重新导出镜像和已选的环境变量。HTTPS 用户还要保留 `DEEPSEEK_BOT_HOST`。多套部署须分别指定 `COMPOSE_PROJECT_NAME`、`DEEPSEEK_BOT_DATA_VOLUME` 和端口，避免复用卷。

先等当前任务结束。脚本在短暂停服后备份完整的 `/data`，然后恢复服务原先的运行状态。备份含会话、附件、已安装工具、模型凭据和设备授权。请把归档加密后移到受保护的离线存储，另存可信 SHA-256 摘要。备份不含网关证书及自行挂载的其他目录。不要上传到仓库或工单。

```sh
export OLD_IMAGE="$DEEPSEEK_BOT_IMAGE"
mkdir -p backups
bash deploy/deepseek/volume.sh backup backups/before-update.tar.gz
```

将新版 Actions 制品解压至另一个目录，校验并加载镜像，保留旧镜像和此前使用的 Compose 目录。下面用 `../new-release` 表示新版目录。默认部署重新启动时沿用原卷。

```sh
(cd ../new-release && sha256sum -c SHA256SUMS && docker load -i deepseek-bot.tar.gz) &&
export DEEPSEEK_BOT_IMAGE="$(cut -d= -f2 ../new-release/image.env)" &&
docker compose -f ../new-release/compose.deepseek.yml up -d --pull never --wait
```

若已启用 HTTPS，升级命令也需在 `up` 前增加 `-f ../new-release/deploy/deepseek/https.yml`。检查助手、附件、会话和工作区。恢复旧版时，请从升级前的可信归档恢复至全新的卷，避免旧程序直接打开已迁移的数据库。下面的恢复命令会拒绝已存在的卷和摘要不符的备份。

```sh
export DEEPSEEK_BOT_IMAGE="$OLD_IMAGE"
bash deploy/deepseek/volume.sh restore backups/before-update.tar.gz deepseek-bot_recovered &&
export DEEPSEEK_BOT_DATA_VOLUME=deepseek-bot_recovered &&
export DEEPSEEK_BOT_DATA_EXTERNAL=true &&
docker compose -f compose.deepseek.yml up -d --pull never --wait
```

HTTPS 恢复时在 `up` 前加上 `-f deploy/deepseek/https.yml`。切换后重新确认恢复的工作目录，并检查自备份起已撤销的设备，必要时立即再次撤销。旧卷会保留。保存新卷名、外部卷开关和镜像引用，以便下次启动使用相同配置。

## 验收证据

工作流分别构建固定提交 `f2148b2a4a1dd38d6a6f7961fb8364aab8e73e43` 和当前提交的 Web 应用与服务，共用本轮运行环境。测试在隔离的临时 Compose 项目中进行。报告位于 `container-evidence/report.json`，只记录阶段、提交、工具版本和错误类型。HTTPS 测试使用本轮 Caddy 内部证书，域名解析、公共证书、真实付费模型、跨公网设备和宿主沙盒能力仍需在实际部署环境检查。
