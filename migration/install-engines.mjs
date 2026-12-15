// GitHub Actions 先用 actions/setup-node 安装锁定的官方发行版，再执行本脚本。
// --runtime-only 只准备运行环境，搭配 --with-dsh 将 DSH 预装到只读资源中。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MANAGED_NODE_VERSION, MANAGED_PACKAGES } from "../server/engine-versions.ts";

const { values } = parseArgs({ options: {
  "runtime-only": { type: "boolean" },
  "with-dsh": { type: "boolean" },
  "runtime-dir": { type: "string" },
} });
assert.equal(process.versions.node, MANAGED_NODE_VERSION, "请在 Actions 中使用指定的 Node 版本");
const target = resolve(values["runtime-dir"] || process.env.DEEPSEEK_BOT_RUNTIME_DIR || "dist-native/work-runtime");
const windows = process.platform === "win32";
const source = windows ? dirname(process.execPath) : dirname(dirname(process.execPath));
const node = join(target, windows ? "node.exe" : "bin/node");
const npmPath = windows ? "node_modules/npm" : "lib/node_modules/npm";
const npm = join(target, npmPath, "bin/npm-cli.js");
assert.notEqual(source, target);
mkdirSync(dirname(node), { recursive: true });
copyFileSync(process.execPath, node);
cpSync(join(source, npmPath), join(target, npmPath), { recursive: true, verbatimSymlinks: true });
if (existsSync(join(source, "LICENSE"))) copyFileSync(join(source, "LICENSE"), join(target, "LICENSE"));

const profile = resolve(process.env.OMB_DATA_DIR || ".tmp/work-profile");
mkdirSync(profile, { recursive: true, mode: 0o700 });
const scratch = mkdtempSync(join(profile, "probe-"));
try {
  // 模拟无个人账号、无系统 Node、无系统 npm 的桌面环境。只验证启动，无付费请求。
  for (const name of Object.keys(process.env)) {
    if (/^(?:OPENAI|ANTHROPIC|CLAUDE|CODEX|DSH|DEEPSEEK|npm_|NODE_OPTIONS|NODE_PATH|GH_|GITHUB_TOKEN)/i.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    OMB_DATA_DIR: profile, DEEPSEEK_BOT_RUNTIME_DIR: target, HOME: scratch, USERPROFILE: scratch, PATH: "",
    CODEX_HOME: join(scratch, "codex"), CLAUDE_CONFIG_DIR: join(scratch, "claude"),
    DSH_HOME: join(scratch, "dsh"), DSH_AGENTS_HOME: join(scratch, "agents"),
  });
  mkdirSync(process.env.CODEX_HOME);
  const env = {
    ...(windows && { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }),
    HOME: scratch, USERPROFILE: scratch, PATH: dirname(node), TMPDIR: scratch, TMP: scratch, TEMP: scratch,
    CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    DSH_HOME: process.env.DSH_HOME, DSH_AGENTS_HOME: process.env.DSH_AGENTS_HOME,
    NO_COLOR: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  const probe = (command, args) => execFileSync(command, args, {
    cwd: scratch, env, windowsHide: true, timeout: 30_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  assert.equal(probe(node, ["--version"]), "v" + MANAGED_NODE_VERSION);
  const npmVersion = probe(node, [npm, "--version"]);
  assert.match(npmVersion, /^\d+\.\d+\.\d+$/);
  console.log("已验证独立运行环境", { node: MANAGED_NODE_VERSION, npm: npmVersion, platform: process.platform, arch: process.arch });
  if (values["with-dsh"] || !values["runtime-only"]) {
    const { installManagedEngine, getManagedEngine, managedEngineStatus } = await import("../server/work/installer.ts");
    if (values["with-dsh"]) {
      await installManagedEngine("dsh", { dataDir: join(target, "bundled"), runtimeDir: target });
      assert.ok(getManagedEngine("dsh", { dataDir: scratch })?.root.startsWith(join(target, "bundled")));
      console.log("已预装并验证 DSH", MANAGED_PACKAGES.dsh.version);
    }
    if (!values["runtime-only"]) {
      for (const [id, pin] of Object.entries(MANAGED_PACKAGES)) {
        console.log("正在安装并验证", pin.name, pin.version);
        const [engine, duplicate] = await Promise.all([installManagedEngine(id), installManagedEngine(id)]);
        assert.deepEqual(engine, duplicate);
        assert.deepEqual(engine, getManagedEngine(id));
        assert.deepEqual(engine, await installManagedEngine(id));
        assert.equal(engine.node, node);
        assert.equal(engine.version, pin.version);
        assert.equal(engine.args.length, id === "dsh" ? 1 : 0);
        assert.equal(managedEngineStatus(id).installed, true);
        assert.equal(managedEngineStatus(id).installing, false);
        assert.ok(probe(engine.command, [...engine.args, "--version"]).includes(pin.version));
        console.log("已验证安装、重新读取和无凭据启动", pin.name, pin.version);
      }
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
}
