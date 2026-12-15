// 仅在临时的 GitHub 托管运行器上验收实际安装包。所有可变数据放在本轮独立的用户目录。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { smokeInstalledApp } from "./desktop-smoke.mjs";
import { MANAGED_NODE_VERSION, MANAGED_PACKAGES } from "../server/engine-versions.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true", "请使用 GitHub Actions");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted", "请在临时托管设备上执行安装验收");
const platform = process.platform;
const arch = process.arch;
assert.ok(["darwin-arm64", "darwin-x64", "linux-x64", "win32-x64"].includes(platform + "-" + arch));
const { values } = parseArgs({ options: { dir: { type: "string", default: "release" } } });
const dir = resolve(values.dir);
const output = resolve("evidence/desktop-verify");
const home = await mkdtemp(join(process.env.RUNNER_TEMP, "dsb-"));
const version = JSON.parse(await readFile("package.json", "utf8")).version;
const report = { commit: process.env.GITHUB_SHA, platform, arch, version, passed: false, checks: [], signatures: {}, screenshots: [] };
await mkdir(output, { recursive: true });
const save = () => writeFile(join(output, "report.json"), JSON.stringify(report, null, 2) + "\n");
const stage = async label => {
  console.log(label);
  report.stage = label;
  await save();
};
const done = async () => {
  report.checks.push(report.stage);
  await save();
};

function command(executable, args, { required = true, env, timeout = 90_000, silent = false } = {}) {
  const result = spawnSync(executable, args, {
    timeout, encoding: "utf8", stdio: silent ? "ignore" : ["ignore", "pipe", "pipe"],
    windowsHide: true, maxBuffer: 8 * 1024 * 1024, env,
  });
  if (required && result.status !== 0) {
    const text = [result.stdout, result.stderr].join(" ");
    const diagnosis = [
      [/not enough space|no space left/i, "磁盘空间不足"],
      [/unmet dependencies|dependency problems/i, "安装依赖缺失"],
      [/failed to fetch|temporary failure resolving/i, "依赖下载失败"],
      [/permission denied|access is denied/i, "运行器权限不足"],
      [/cannot find module|err_module_not_found/i, "模块未打包"],
    ].find(([pattern]) => pattern.test(text))?.[1];
    report.command = { name: basename(executable), code: result.status, signal: result.signal, error: result.error?.code, diagnosis };
    throw new Error("外部命令失败");
  }
  return { ok: result.status === 0, stdout: (result.stdout ?? "").trim(), stderr: result.stderr ?? "" };
}

async function hash(file) {
  const digest = createHash("sha256");
  for await (const part of createReadStream(file)) digest.update(part);
  return digest.digest("hex");
}

async function installer() {
  const suffix = { darwin: ".dmg", linux: ".deb", win32: "-setup.exe" }[platform];
  const names = (await readdir(dir)).filter(name => name.endsWith(suffix));
  assert.equal(names.length, 1);
  const [name] = names;
  assert.match(name, /^[A-Za-z0-9_.+-]+$/);
  assert.ok(name.includes(version));
  const file = join(dir, name);
  const sha256 = await hash(file);
  report.installer = { name, bytes: (await stat(file)).size, sha256 };
  const line = sha256 + "  " + name + "\n";
  await writeFile(file + ".sha256", line);
  await writeFile(join(output, name + ".sha256"), line);
  assert.equal(await readFile(file + ".sha256", "utf8"), line);
  return file;
}

function macSignature(path) {
  const details = command("/usr/bin/codesign", ["--display", "--verbose=4", path], { required: false });
  const type = !details.ok ? "无签名或无法读取" : /Signature=adhoc|flags=.*\(adhoc\)/i.test(details.stderr)
    ? "临时签名" : /Authority=Developer ID Application:/.test(details.stderr) ? "开发者签名" : "其他签名";
  return {
    type,
    valid: command("/usr/bin/codesign", ["--verify", "--deep", "--strict", path], { required: false }).ok,
    stapled: command("/usr/bin/xcrun", ["stapler", "validate", path], { required: false, timeout: 20_000 }).ok,
  };
}

async function installMac(file) {
  report.signatures.installer = macSignature(file);
  const mount = join(home, "volume");
  const applications = join(home, "Applications");
  const name = "DeepSeek Bot.app";
  await mkdir(applications);
  const app = join(applications, name);
  command("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, file]);
  try {
    command("/usr/bin/ditto", [join(mount, name), app], { timeout: 180_000 });
  } finally {
    command("/usr/bin/hdiutil", ["detach", mount]);
  }
  const plist = join(app, "Contents", "Info.plist");
  const get = key => command("/usr/libexec/PlistBuddy", ["-c", "Print :" + key, plist]).stdout;
  assert.equal(get("CFBundleIdentifier"), "com.dearlicy.deepseekbot");
  assert.equal(get("CFBundleShortVersionString"), version);
  const executable = join(app, "Contents", "MacOS", get("CFBundleExecutable"));
  assert.ok(command("/usr/bin/lipo", ["-archs", executable]).stdout.split(/\s+/).includes(arch === "x64" ? "x86_64" : "arm64"));
  report.signatures.application = macSignature(app);
  report.signatures.application.gatekeeper = command("/usr/sbin/spctl", ["--assess", "--type", "execute", app], { required: false, timeout: 30_000 }).ok;
  return { executable, resources: join(app, "Contents", "Resources") };
}

function windowsSignature(file) {
  const status = command("powershell.exe", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; (Get-AuthenticodeSignature -LiteralPath $env:DSB_VERIFY_FILE).Status.ToString()",
  ], { env: { ...process.env, DSB_VERIFY_FILE: file } }).stdout;
  assert.match(status, /^[A-Za-z]+$/);
  return { status, valid: status === "Valid" };
}

async function installWindows(file) {
  report.signatures.installer = windowsSignature(file);
  const requested = join(home, "app");
  assert.ok(!/\s/.test(requested));
  // /D 必须是最后一个未加引号的参数。部分单击安装器使用固定的当前用户目录。
  const targets = [requested, ...["deepseek-bot", "DeepSeek Bot"].map(name => join(process.env.LOCALAPPDATA, "Programs", name))];
  const candidates = targets.map(folder => join(folder, "DeepSeek Bot.exe"));
  for (const path of candidates) assert.equal(await stat(path).catch(() => null), null);
  // 安装包包含浏览器、工作运行环境和大量依赖，Windows 的逐文件检查可能超过五分钟。
  command(file, ["/S", "/D=" + requested], { timeout: 600_000, silent: true });
  for (const executable of candidates) {
    if (!(await stat(executable).catch(() => null))?.isFile()) continue;
    report.signatures.application = windowsSignature(executable);
    return { executable, resources: join(dirname(executable), "resources") };
  }
  throw new Error("安装器未生成桌面应用");
}

function installLinux(file) {
  const field = name => command("dpkg-deb", ["--field", file, name]).stdout;
  const name = field("Package");
  assert.equal(name, "deepseek-bot");
  assert.equal(field("Architecture"), "amd64");
  assert.ok(field("Version").startsWith(version));
  const embedded = command("ar", ["t", file]).stdout.split("\n").some(member => /^_gpg/.test(member));
  report.signatures.installer = { embedded, status: embedded ? "存在内嵌签名，未核验身份" : "没有内嵌签名" };
  command("sudo", ["-n", "env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "--no-install-recommends", file], { timeout: 300_000 });
  assert.equal(command("dpkg-query", ["-W", "-f=" + "$" + "{Status}", name]).stdout, "install ok installed");
  const installed = command("dpkg-query", ["-L", name]).stdout.split("\n");
  const executable = installed.find(path => /^\/opt\/[^/]+\/deepseek-bot$/.test(path));
  assert.ok(executable);
  assert.ok(installed.some(path => path.startsWith("/usr/share/applications/") && path.endsWith(".desktop")));
  report.signatures.application = { status: "使用安装包 SHA-256 核对完整性" };
  return { executable, resources: join(dirname(executable), "resources") };
}

async function checkResources({ resources, executable }) {
  await access(executable);
  for (const asset of [
    "app.asar", "ui/index.html", "server/desktop-entry.mjs", "licenses/OpenMausBot-LICENSE.txt",
    "licenses/OpenMausBot-NOTICE.txt", "server/work/bundles/plugin.js",
  ]) assert.ok((await stat(join(resources, asset))).size > 0);
  const runtime = join(resources, "work-runtime");
  const bin = join(runtime, platform === "win32" ? "node.exe" : "bin/node");
  const npm = join(runtime, platform === "win32" ? "" : "lib", "node_modules/npm/bin/npm-cli.js");
  const pnpm = join(runtime, "package-manager/bin/pnpm.cjs");
  const dsh = join(runtime, "bundled/tools/standalone/work/dsh");
  const current = JSON.parse(await readFile(join(dsh, "current.json"), "utf8"));
  assert.equal(current.version, MANAGED_PACKAGES.dsh.version);
  assert.equal(current.platform, platform + "-" + arch);
  assert.match(current.release, /^[a-f0-9-]{36}$/);
  const entry = join(dsh, current.release, current.entry);
  assert.equal(await realpath(entry), await realpath(join(dsh, current.release, "node_modules/@deepseek-ai/dsh/lib/bin.js")));
  const env = {
    PATH: dirname(bin), TMPDIR: home, HOME: home, USERPROFILE: home, TMP: home, TEMP: home,
    DSH_HOME: join(home, "dsh"), DSH_AGENTS_HOME: join(home, "agents"), DO_NOT_TRACK: "1", CI: "true",
    ...(platform === "win32" ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
      ComSpec: process.env.ComSpec, APPDATA: home, LOCALAPPDATA: home } : {}),
  };
  const probe = (...args) => command(bin, [...args, "--version"], { env }).stdout;
  const node = probe();
  assert.equal(node, "v" + MANAGED_NODE_VERSION);
  const npmVersion = probe(npm);
  assert.match(npmVersion, /^\d+\.\d+\.\d+$/);
  const pnpmVersion = probe(pnpm);
  assert.equal(pnpmVersion, "10.33.0");
  assert.ok(probe(entry).includes(current.version));
  report.runtime = { node, npm: npmVersion, pnpm: pnpmVersion, dsh: current.version };
}

try {
  await stage("生成并记录安装包摘要");
  const file = await installer();
  await done();
  await stage("安装当前平台的发行包并记录签名状态");
  const app = await ({ darwin: installMac, linux: installLinux, win32: installWindows }[platform])(file);
  await done();
  await stage("从已安装的程序资源运行 Node、npm、pnpm 和 DSH");
  await checkResources(app);
  await done();
  await smokeInstalledApp({ ...app, home, report, output, stage, done });
  await stage("复核安装包未被修改");
  assert.equal(await hash(file), report.installer.sha256);
  await done();
  report.passed = true;
  report.stage = "验收完成";
} catch (error) {
  // Electron 的错误可能带本机启动参数、地址或用户目录，不写入日志或外部归档。
  report.failure = { type: error.name, code: error.code,
    line: error.stack?.match(/(desktop-(?:smoke|verify)\.mjs:\d+)/)?.[1] };
  process.exitCode = 1;
} finally {
  await save();
  console.log(JSON.stringify(report));
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => {});
}
