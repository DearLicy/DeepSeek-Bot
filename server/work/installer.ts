// 受管工作引擎只接受内置标识。安装、检查和使用均不查询个人 PATH 或 CLI 配置。
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeFileAtomic } from "../atomic.ts";
import { DATA_DIR } from "../config.ts";
import { NPM_INSTALL_TIMEOUT_MS, PROBE_TIMEOUT_MS } from "../engine-install.ts";
import { standaloneEnginesRoot } from "../engine-roots.ts";
import { MANAGED_NATIVE_INTEGRITY, MANAGED_NODE_VERSION, MANAGED_PACKAGES } from "../engine-versions.ts";
import { killCliTree, spawnCli } from "../procs.ts";

export type ManagedEngineId = keyof typeof MANAGED_PACKAGES;
export interface ManagedEngine {
  id: ManagedEngineId;
  version: string;
  command: string;
  args: string[];
  node: string;
  root: string;
}
export interface ManagedEngineOptions {
  dataDir?: string;
  runtimeDir?: string;
  signal?: AbortSignal;
  force?: boolean;
}
export interface ManagedEngineStatus {
  id: ManagedEngineId;
  version: string;
  installed: boolean;
  installing: boolean;
}

const platform = process.platform + "-" + process.arch;
const jobs = new Map<string, { controller: AbortController; result: Promise<ManagedEngine> }>();

export function isManagedEngineId(value: unknown): value is ManagedEngineId {
  return typeof value === "string" && Object.hasOwn(MANAGED_PACKAGES, value);
}

function installationDir(id: ManagedEngineId, options: ManagedEngineOptions): string {
  if (!isManagedEngineId(id)) throw new Error("不支持这个工作引擎。");
  return resolve(standaloneEnginesRoot(options.dataDir ?? DATA_DIR), "work", id);
}

function runtime(options: ManagedEngineOptions) {
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const dir = options.runtimeDir || process.env.DEEPSEEK_BOT_RUNTIME_DIR || join(resources ?? dirname(process.execPath), "work-runtime");
  if (!isAbsolute(dir)) throw new Error("内置运行环境路径无效。");
  const windows = process.platform === "win32";
  return {
    dir,
    node: windows ? join(dir, "node.exe") : join(dir, "bin", "node"),
    npm: join(windows ? dir : join(dir, "lib"), "node_modules", "npm", "bin", "npm-cli.js"),
  };
}

const platformPackage = (id: "claude" | "codex") => MANAGED_PACKAGES[id].name + "-" + platform;
const modules = (root: string, pkg: string) => join(root, "node_modules", pkg);

function inside(path: string, dir: string): boolean {
  const rel = relative(realpathSync(dir), realpathSync(path));
  return !!rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

function engineAt(id: ManagedEngineId, root: string, node: string, entry: string): ManagedEngine {
  const pkg = modules(root, id === "dsh" ? MANAGED_PACKAGES[id].name : platformPackage(id));
  const file = join(root, entry);
  const valid = id === "dsh" ? file === join(pkg, "lib", "bin.js") : [id, id + ".exe"].includes(basename(file));
  if (!valid || !inside(pkg, root) || !inside(file, pkg) || !lstatSync(file).isFile() || !existsSync(node)) {
    throw new Error("工作引擎文件不完整，请重新安装。");
  }
  return { id, root, node, version: MANAGED_PACKAGES[id].version,
    command: id === "dsh" ? node : file, args: id === "dsh" ? [file] : [] };
}

// 只有完整安装且通过版本探测的副本才有当前记录。旧进程继续使用原目录。
function readEngine(id: ManagedEngineId, dir: string, node: string): ManagedEngine | null {
  try {
    const saved = JSON.parse(readFileSync(join(dir, "current.json"), "utf8"));
    if (saved?.platform !== platform || saved.version !== MANAGED_PACKAGES[id].version || saved.runtime !== MANAGED_NODE_VERSION ||
        typeof saved.release !== "string" || !/^[a-f0-9-]{36}$/.test(saved.release) || typeof saved.entry !== "string") return null;
    const root = join(dir, saved.release);
    if (!inside(root, dir) || !lstatSync(root).isDirectory()) return null;
    return engineAt(id, root, node, saved.entry);
  } catch {
    return null;
  }
}

export function getManagedEngine(id: ManagedEngineId, options: ManagedEngineOptions = {}): ManagedEngine | null {
  const dir = installationDir(id, options);
  const bundled = runtime(options);
  const installed = readEngine(id, dir, bundled.node);
  if (installed || id !== "dsh") return installed;
  // 发行包内的 DSH 只读使用。修复时另存到应用数据目录，不修改签名资源。
  const fallback = installationDir(id, { dataDir: join(bundled.dir, "bundled") });
  return dir === fallback ? null : readEngine(id, fallback, bundled.node);
}

export function managedEngineStatus(id: ManagedEngineId, options: ManagedEngineOptions = {}): ManagedEngineStatus {
  const dir = installationDir(id, options);
  return { id, version: MANAGED_PACKAGES[id].version, installed: !!getManagedEngine(id, options), installing: jobs.has(dir) };
}

export function cancelManagedEngineInstall(id: ManagedEngineId, options: ManagedEngineOptions = {}): boolean {
  const job = jobs.get(installationDir(id, options));
  if (!job || job.controller.signal.aborted) return false;
  job.controller.abort();
  return true;
}

function isolatedEnvironment(home: string, node: string): NodeJS.ProcessEnv {
  // 白名单避免继承 npm 登录、代理、个人工作引擎密钥、NODE_OPTIONS 或用户初始化脚本。
  return {
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } : {}),
    PATH: dirname(node), HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    APPDATA: join(home, "appdata"), LOCALAPPDATA: join(home, "local"),
    XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"),
    CODEX_HOME: join(home, "codex"), CLAUDE_CONFIG_DIR: join(home, "claude"),
    DSH_HOME: join(home, "dsh"), DSH_AGENTS_HOME: join(home, "agents"),
    npm_config_userconfig: join(home, "user.npmrc"), npm_config_globalconfig: join(home, "global.npmrc"),
    npm_config_cache: join(home, "npm-cache"), npm_config_update_notifier: "false",
    DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", NO_COLOR: "1",
  };
}

class InstallFailure extends Error {}
function checkCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw Object.assign(new InstallFailure("已取消安装工作引擎。"), { name: "AbortError" });
}

async function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, npm = false): Promise<string> {
  checkCancelled(signal);
  const child = spawnCli(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end();
  // 安装器输出可能包含路径或认证信息。只在内存中保留短版本输出。
  let output = "";
  let npmCode: string | undefined;
  const collect = (chunk: Buffer) => {
    if (npm) npmCode ??= /\b(?:EINTEGRITY|ENOENT|EACCES|ENOSPC|E404|ETARGET|EBADPLATFORM|EBADENGINE|ERESOLVE|ETIMEDOUT|ECONNRESET|EAI_AGAIN|EUSAGE)\b/.exec(chunk.toString("utf8"))?.[0];
    else if (output.length < 4096) output += chunk.toString("utf8").slice(0, 4096);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const timeout = AbortSignal.timeout(npm ? NPM_INSTALL_TIMEOUT_MS : PROBE_TIMEOUT_MS);
  const stop = AbortSignal.any([signal, timeout]);
  let stopped!: () => void;
  const interrupted = new Promise<null>((done) => { stopped = () => done(null); });
  let stopping: Promise<boolean> | undefined;
  const terminate = () => {
    stopping = killCliTree(child).catch(() => false);
    void stopping.then(stopped);
  };
  stop.addEventListener("abort", terminate, { once: true });
  if (stop.aborted) terminate();
  try {
    const closed = new Promise<number | null>((done) => {
      child.once("error", () => done(null));
      child.once("close", done);
    });
    const code = await Promise.race([closed, interrupted]);
    if (stopping && !(await stopping)) throw new InstallFailure("无法确认安装进程已退出，请重启宿主后重试。");
    checkCancelled(signal);
    if (timeout.aborted) throw new InstallFailure("安装或检查工作引擎超时，请重试。");
    if (code !== 0) throw new InstallFailure(npm
      ? "下载工作引擎失败" + (npmCode ? "（" + npmCode + "）" : "") + "，请检查网络和磁盘空间后重试。"
      : "内置运行环境或工作引擎启动失败。");
    return output.trim();
  } finally {
    stop.removeEventListener("abort", terminate);
  }
}

interface LockEntry { version: string; integrity: string; resolved: string }

function checkLock(root: string, id: ManagedEngineId): void {
  const packages: Record<string, LockEntry> = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")).packages;
  const check = (name: string, version: string, integrity: string) => {
    const actual = packages?.["node_modules/" + name];
    if (!actual || !integrity || actual.version !== version || actual.integrity !== integrity ||
        !actual.resolved?.startsWith("https://registry.npmjs.org/")) {
      throw new InstallFailure("工作引擎版本或安装包摘要不匹配，已停止安装。");
    }
  };
  const pin = MANAGED_PACKAGES[id];
  check(pin.name, pin.version, pin.integrity);
  if (id !== "dsh") {
    check(platformPackage(id), id === "codex" ? pin.version + "-" + platform : pin.version, MANAGED_NATIVE_INTEGRITY[id][platform]);
  }
}

// 直接使用平台包中的原生文件，绕开 npm 命令垫片和安装脚本。两个供应商的目录布局不同。
function findNative(dir: string, id: "codex" | "claude", depth = 0): string | undefined {
  if (!existsSync(dir)) return undefined;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isFile() && (entry.name === id || entry.name === id + ".exe")) return path;
    if (entry.isDirectory() && depth < 4) {
      const found = findNative(path, id, depth + 1);
      if (found) return found;
    }
  }
}

async function install(id: ManagedEngineId, dir: string, options: ManagedEngineOptions, signal: AbortSignal): Promise<ManagedEngine> {
  checkCancelled(signal);
  const { node, npm } = runtime(options);
  if (!existsSync(node) || !existsSync(npm)) throw new InstallFailure("缺少内置 Node 和 npm，请修复应用后重试。");
  if (id !== "dsh" && !MANAGED_NATIVE_INTEGRITY[id][platform]) throw new InstallFailure("当前平台暂不支持此工作引擎。");
  const release = randomUUID();
  const root = join(dir, release);
  const home = join(root, ".install");
  const env = isolatedEnvironment(home, node);
  const pin = MANAGED_PACKAGES[id];
  let active = false;
  try {
    await mkdir(home, { recursive: true, mode: 0o700 });
    await mkdir(env.CODEX_HOME!, { mode: 0o700 });
    if (await run(node, ["--version"], home, env, signal) !== "v" + MANAGED_NODE_VERSION) {
      throw new InstallFailure("内置 Node 版本不匹配，请修复应用后重试。");
    }
    await writeFile(join(root, "package.json"), JSON.stringify({ private: true, dependencies: { [pin.name]: pin.version } }), { mode: 0o600 });
    const flags = ["--prefix", root, "--ignore-scripts", "--include=optional", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org/"];
    // 先固定并校验依赖图，再让 npm ci 按锁中的完整性摘要下载。全程不运行第三方安装脚本。
    await run(node, [npm, "install", "--package-lock-only", ...flags], root, env, signal, true);
    checkLock(root, id);
    await run(node, [npm, "ci", ...flags], root, env, signal, true);
    const file = id === "dsh" ? join(modules(root, pin.name), "lib", "bin.js") : findNative(modules(root, platformPackage(id)), id);
    if (!file || !existsSync(file)) throw new InstallFailure("缺少当前平台的工作引擎文件，请重试。");
    const entry = relative(root, file);
    const engine = engineAt(id, root, node, entry);
    if (id !== "dsh" && process.platform !== "win32") await chmod(engine.command, 0o755);
    const output = await run(engine.command, [...engine.args, "--version"], home, env, signal);
    if (!output.split(/[^0-9A-Za-z.+-]+/).some((token) => token === pin.version || token === "v" + pin.version)) {
      throw new InstallFailure("工作引擎启动后的版本与安装版本不一致。");
    }
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
    checkCancelled(signal);
    writeFileAtomic(join(dir, "current.json"), JSON.stringify({ platform, version: pin.version, runtime: MANAGED_NODE_VERSION, release, entry }), { mode: 0o600 });
    active = true;
    return engine;
  } catch (error) {
    checkCancelled(signal);
    if (error instanceof InstallFailure) throw error;
    throw new InstallFailure("工作引擎安装失败，请检查磁盘权限和可用空间后重试。");
  } finally {
    if (!active) await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

export async function installManagedEngine(id: ManagedEngineId, options: ManagedEngineOptions = {}): Promise<ManagedEngine> {
  const dir = installationDir(id, options);
  if (options.signal) checkCancelled(options.signal);
  const current = jobs.get(dir);
  if (current) return current.result;
  const installed = !options.force && getManagedEngine(id, options);
  if (installed) return installed;
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const result = install(id, dir, options, signal).finally(() => jobs.delete(dir));
  jobs.set(dir, { controller, result });
  return result;
}
