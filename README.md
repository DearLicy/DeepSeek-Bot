# DeepSeek Bot

基于 [OpenMausBot OSS v0.1.206](https://github.com/milind-soni/OpenMausBot/tree/7ba542e05ee533c97db254984ba2e2b185a483f3) 的独立社区项目。沿用上游 React、Vite、Tailwind、服务端、Electron、Bot 与会话状态。当前处于迁移分支，功能和发行状态以 [验收记录](docs/ACCEPTANCE.md) 为准。

- [计划书 v2](docs/PROJECT_PLAN.md) · [来源与校验](docs/UPSTREAM.md) · [GitHub Actions](https://github.com/DearLicy/DeepSeek-Bot/actions)
- 浏览器使用上游服务与一次性配对。个人服务器的托管数据默认放在 `~/.deepseek-bot`。旧应用数据不会自动合并。沿用 `OMB_DATA_DIR` 可显式选择独立目录。
- 桌面入口为 `electron/boot.mjs`，自定义链接使用 `deepseek-bot://`。新版本禁用原项目的默认遥测、商业推送及更新下载。
- [现有 Pages 预览](https://dearlicy.github.io/DeepSeek-Bot/) 仍为旧原型。原型本地历史、密钥和附件不会自动发送到新应用。

## 工程验证

仓库锁定 pnpm 10.33.0。类型检查、原工程测试、Vite、Chromium、桌面和容器产物统一在 GitHub Actions 运行。逐屏测试使用真实服务端、真实配对和上游测试引擎，不产生模型费用。下载 `visual-review` 后打开 `index.html` 可核对每个尺寸的原版、二开和像素差异。

## 来源和授权

保留上游 [LICENSE](LICENSE)、[NOTICE](NOTICE)、[LICENSING.md](LICENSING.md) 及 [第三方声明](third_party/)。原项目文档、代码注释及历史测试中可能包含上游项目名和内部协议名。请使用本仓库的发行入口。独立社区项目，与上游作者、DeepSeek 及其关联方无隶属关系。
