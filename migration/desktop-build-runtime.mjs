// 运行环境必须位于 app.asar 之外。electron-builder 会过滤资源根目录中的 node_modules，
// 而 Windows 的 npm 就在该处。打包钩子只接受本机架构，并复制完整依赖树。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { MANAGED_NODE_VERSION, MANAGED_PACKAGES } from "../server/engine-versions.ts";

const read = (file) => JSON.parse(readFileSync(file, "utf8"));

// @electron/osx-sign 1.3.3 递归 Promise.all 扫描每个目录，判断是否为二进制时
// 会一次打开成千上万个文件。只在打包进程里限制这个读取步骤，保留全部文件、
// 原判断逻辑和签名验证。依赖通过打包器自身解析，避免碰到项目的其他版本。
function limitMacSigningReads() {
  const require = createRequire(import.meta.url);
  const builder = createRequire(require.resolve("electron-builder"));
  const packager = createRequire(builder.resolve("app-builder-lib"));
  const signing = createRequire(packager.resolve("@electron/osx-sign"));
  const binary = signing("isbinaryfile");
  const check = binary.isBinaryFile;
  assert.equal(typeof check, "function", "请核对已锁定的 macOS 签名扫描依赖");
  const lanes = Array.from({ length: 48 }, () => Promise.resolve());
  let cursor = 0;
  binary.isBinaryFile = (...args) => {
    const i = cursor++ % lanes.length;
    const result = lanes[i].then(() => check(...args));
    lanes[i] = result.catch(() => {});
    return result;
  };
  console.log("macOS 签名扫描并发上限", lanes.length);
}

// 准备阶段的配置文件只用于安装。所有依赖目录都遵循相同规则，生成的副本会再逐项检查。
const excluded = new Set([".install", ".npmrc", ".env", "npm-cache"]);
function checkTree(root) {
  const origin = realpathSync(root);
  const secure = (file, mode, directory) => {
    // npm 用 0600 写入登记，.deb 由 root 安装后普通用户也要能读取。
    const wanted = directory || (mode & 0o111) !== 0 ? 0o755 : 0o644;
    if (process.platform !== "win32" && (mode & 0o7777) !== wanted) chmodSync(file, wanted);
  };
  secure(root, lstatSync(root).mode, true);
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    assert.ok(!excluded.has(entry.name), "运行环境中存在安装临时文件或用户配置");
    if (entry.isSymbolicLink()) {
      const rel = relative(origin, realpathSync(path));
      assert.ok(!isAbsolute(readlinkSync(path)) && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep), "运行环境的链接越界");
      continue;
    }
    assert.ok(entry.isDirectory() || entry.isFile(), "运行环境中存在非常规文件");
    secure(path, lstatSync(path).mode, entry.isDirectory());
  }
}

export function stageManagedRuntime(source, resources, platform, arch) {
  assert.equal(platform, process.platform, "请在目标系统准备内置引擎");
  assert.equal(arch, process.arch, "请在目标架构准备内置引擎");
  if (platform === "darwin") limitMacSigningReads();
  const root = join(resources, "work-runtime");
  const win = platform === "win32";
  const base = join(source, "bundled", "tools", "standalone", "work", "dsh");
  const pin = read(join(base, "current.json"));
  assert.equal(pin.platform, platform + "-" + arch, "DSH 登记的平台与安装包不符");
  assert.equal(pin.version, MANAGED_PACKAGES.dsh.version);
  assert.equal(pin.runtime, MANAGED_NODE_VERSION);
  assert.match(pin.release, /^[0-9a-f-]{36}$/);
  assert.equal(pin.entry, join("node_modules", MANAGED_PACKAGES.dsh.name, "lib", "bin.js"));
  assert.deepEqual(readdirSync(base).sort(), ["current.json", pin.release].sort(), "发行版只能包含当前版本的 DSH");
  cpSync(source, root, {
    recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true,
    filter: path => !excluded.has(basename(path)),
  });
  checkTree(root);

  const bin = win ? root : join(root, "bin");
  const node = join(bin, win ? "node.exe" : "node");
  const npm = join(win ? root : join(root, "lib"), "node_modules", "npm");
  const manager = join(root, "package-manager");
  const dsh = join(root, relative(source, base), pin.release, pin.entry);
  const home = mkdtempSync(join(tmpdir(), "dsb-verify-"));
  try {
    const env = {
      ...(win ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } : {}),
      PATH: bin, HOME: home, USERPROFILE: home, TEMP: home, TMPDIR: home, TMP: home,
      APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
      DSH_HOME: join(home, "dsh"), DSH_AGENTS_HOME: join(home, "agents"), NO_COLOR: "1",
      npm_config_manage_package_manager_versions: "false", npm_config_update_notifier: "false",
    };
    const probe = (...args) => execFileSync(node, args, {
      cwd: home, env, timeout: 60_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    }).trim();
    assert.equal(probe("--version"), "v" + MANAGED_NODE_VERSION);
    assert.equal(probe(join(npm, "bin", "npm-cli.js"), "--version"), read(join(npm, "package.json")).version);
    assert.equal(probe(join(manager, "bin", "pnpm.cjs"), "--version"), read(join(manager, "package.json")).version);
    assert.ok(probe(dsh, "--version").split(/[^a-z0-9.+-]+/i).some(value => value === pin.version || value === "v" + pin.version),
      "应用内的 DSH 版本校验失败");
    console.log("已在资源目录内验证 Node、npm、pnpm 和 DSH", pin.platform, pin.version);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}
