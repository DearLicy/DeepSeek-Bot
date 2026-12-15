// 每个任务在对应系统安装锁定依赖并准备 work-runtime，然后只构建本机安装包。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

assert.equal(process.env.GITHUB_ACTIONS, "true", "请在 GitHub Actions 中打包");
const root = fileURLToPath(new URL("../", import.meta.url));
const { platform, arch } = process;
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const target = {
  darwin: ["--mac", "dmg", arch + ".dmg"],
  win32: ["--win", "nsis", "setup.exe"],
  linux: ["--linux", "deb", "amd64.deb"],
}[platform];
assert.ok(target && (arch === "x64" || (platform === "darwin" && arch === "arm64")), "不支持的桌面系统或架构");
assert.ok(existsSync(join(root, "dist-native", "work-runtime", "bundled")), "请先准备 DSH、npm 和 Node");
const env = {
  ...process.env,
  CSC_IDENTITY_AUTO_DISCOVERY: "false",
  OMB_OFF_THE_GRID: "1", OMB_TELEMETRY: "0", OMB_DAILY_CHECKIN: "0", DO_NOT_TRACK: "1",
  OPENMAUSBOT_CUA_ARCHES: arch, OPENMAUSBOT_CUA_ARCHES_PARTIAL: "1",
};
for (const name of Object.keys(env)) {
  if (/^(?:(?:WIN_)?CSC_(?!IDENTITY_AUTO_DISCOVERY)|APPLE_|GH_TOKEN|GITHUB_TOKEN|ELECTRON_BUILDER_PUBLISH)/i.test(name)) delete env[name];
}

// 指针辅助程序的 Package.swift 依赖 Swift 6.2。选择当前系统已安装的稳定版工具链，
// 只影响本次打包进程，避免修改共享的 xcode-select 配置。
if (platform === "darwin") {
  const versions = readdirSync("/Applications").filter(name => /^Xcode_\d+(?:\.\d+)*\.app$/.test(name))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  if (versions.length) env.DEVELOPER_DIR = join("/Applications", versions[0], "Contents", "Developer");
  const version = execFileSync("xcrun", ["swiftc", "--version"], { env, encoding: "utf8" }).match(/Swift version (\d+)\.(\d+)/i);
  assert.ok(version && (Number(version[1]) > 6 || (version[1] === "6" && Number(version[2]) >= 2)), "需要 Swift 6.2 或更新版本");
  console.log("打包工具链", version[0]);
}

function pnpm(...args) {
  console.log("执行 pnpm", ...args);
  // Windows 上 pnpm.cmd 要经 cmd.exe，所有参数仅来自上面固定的目标和项目内的脚本名。
  if (platform === "win32") {
    assert.ok(args.every(value => /^[a-z0-9:-]+$/i.test(value)));
    execFileSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", ["pnpm", ...args].join(" ")],
      { cwd: root, stdio: "inherit", env });
    return;
  }
  execFileSync("pnpm", args, { cwd: root, stdio: "inherit", env });
}

// 分步调用原 package:prepare，浏览器和隧道只下载当前架构。
for (const script of ["build", "build:server", "build:companion", "build:updater", "build:android-tools"]) pnpm(script);
pnpm("build:cloudflared", "--current");
pnpm("build:browser", "--current");
pnpm("build:duckdb");
if (platform === "darwin") {
  pnpm("build:speech");
  pnpm("build:pointer");
  pnpm("build:cua");
} else pnpm(platform === "win32" ? "build:cua:win" : "build:cua:linux");

for (const file of [
  "dist/index.html", "dist-server/index.js", "dist-server/desktop-entry.mjs", "dist-companion/index.js",
  "dist-server/work/bundles/plugin.js", "dist-server/work/delegation/plugin.js",
  "electron/vendor/electron-updater.cjs", "electron/boot.mjs", "electron/preload.cjs",
]) assert.ok(lstatSync(join(root, file)).isFile(), "桌面包缺少 " + file);

const [os, format, suffix] = target;
pnpm("exec", "electron-builder", os, format, "--" + arch, "--publish", "never");
const name = "DeepSeek-Bot-" + version + "-" + suffix;
const info = lstatSync(join(root, "release", name));
assert.ok(info.isFile() && info.size > 0, "安装包未生成");
console.log("已生成桌面安装包", name, info.size);
