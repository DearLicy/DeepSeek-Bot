import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { topic, type Command } from "./plugin.ts";
import { BundleError } from "./source.ts";

export interface ActiveProfile {
  home: string;
  workspace: string;
  workspaceId: string;
  sessions: ReadonlySet<string>;
  execute(input: Command): Promise<unknown>;
  exclusive<T>(run: () => Promise<T>): Promise<T>;
}
const profiles = new Set<ActiveProfile>();
type Target = { workspace: string; workspaceId: string | null; sessionId: string | null };
export function findBundleProfile(target: Target): ActiveProfile | undefined {
  const matches = [...profiles].filter(item => item.workspaceId === target.workspaceId && item.workspace === target.workspace &&
    !!target.sessionId && item.sessions.has(target.sessionId));
  return matches.length === 1 ? matches[0] : undefined;
}

const offline = () => new BundleError("当前 DSH 插件管理器暂时不可用，请重新打开该工作会话。");
function send(child: ChildProcess, input: Command) {
  const request = randomUUID();
  return new Promise<unknown>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      child.off("message", receive);
      child.off("disconnect", fail);
      child.off("exit", fail);
    };
    const fail = () => { finish(); reject(offline()); };
    const receive = (message: unknown) => {
      const row = message as { topic?: string; request?: string; state?: unknown } | null;
      if (row?.topic !== topic || row.request !== request) return;
      finish();
      resolve(row.state);
    };
    const timer = setTimeout(fail, input.kind === "list" ? 15_000 : 180_000);
    if (!child.connected) return fail();
    child.on("message", receive);
    child.once("disconnect", fail);
    child.once("exit", fail);
    try { child.send({ topic, request, input }, error => { if (error) fail(); }); }
    catch { fail(); }
  });
}

// DSH 的安装器由应用自带。只传命令执行必需的环境，不继承程序的密钥、代理或登录设置。
export function packageInvocation(node: string, home: string, pnpm: string, inherited = process.env) {
  const env: Record<string, string> = {
    PATH: dirname(node), HOME: home, USERPROFILE: home, APPDATA: join(home, "appdata"), LOCALAPPDATA: join(home, "local"),
    TMPDIR: home, TMP: home, TEMP: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "data"), PNPM_HOME: join(home, "pnpm"), CI: "true", DO_NOT_TRACK: "1",
    npm_config_userconfig: join(home, "npmrc"), npm_config_globalconfig: join(home, "globalrc"),
    npm_config_ignore_scripts: "true", npm_config_manage_package_manager_versions: "false",
    npm_config_registry: "https://registry.npmjs.org/", npm_config_verify_store_integrity: "true",
  };
  for (const key of ["SystemRoot", "WINDIR", "ComSpec", "LANG", "LC_ALL"]) {
    const value = inherited[key];
    if (value !== undefined) env[key] = value;
  }
  return { command: node, args: [pnpm], env };
}

export function createBundleBridge(options: { home: string; nodeBin: string; dshBin: string }) {
  let launcher: string | undefined;
  let active: ActiveProfile | undefined;
  let child: ChildProcess | undefined;
  let serial = Promise.resolve();
  let closed = false;
  const detach = () => {
    if (active) profiles.delete(active);
    active = undefined;
    child?.off("exit", detach);
    child?.off("disconnect", detach);
  };

  async function patch() {
    const entry = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./plugin.ts" : "./work/bundles/plugin.js", import.meta.url));
    const root = process.env.DEEPSEEK_BOT_RUNTIME_DIR;
    const pnpm = root && isAbsolute(root) ? join(root, "package-manager", "bin", "pnpm.cjs") : undefined;
    if (pnpm && existsSync(pnpm)) {
      const home = join(options.home, "bot-pnpm");
      await mkdir(home, { recursive: true, mode: 0o700 });
      launcher = join(options.home, "bot-cli-" + randomUUID() + ".mjs");
      const invocation = packageInvocation(options.nodeBin, home, pnpm);
      await writeFile(launcher, "import { runCli } from " + JSON.stringify(pathToFileURL(options.dshBin).href) +
        ";\nawait runCli({packageManager:" + JSON.stringify(invocation) + "});\n", { flag: "wx", mode: 0o600 });
    }
    return [{ insert: [{ id: "deepseek-bot-bundles", name: entry }] }];
  }

  function attach(runner: ChildProcess, workspaceId: string, workspace: string, sessions: ReadonlySet<string>) {
    if (closed || active) throw offline();
    child = runner;
    active = {
      home: options.home, workspaceId, workspace, sessions,
      execute(input) { return active && !closed ? send(runner, input) : Promise.reject(offline()); },
      exclusive<T>(run: () => Promise<T>) {
        const result = serial.then(run);
        serial = result.then(() => {}, () => {});
        return result;
      },
    };
    profiles.add(active);
    runner.once("exit", detach);
    runner.once("disconnect", detach);
  }

  async function close() {
    closed = true;
    detach();
    if (launcher) await rm(launcher, { force: true });
  }
  return { patch, attach, close, launcher: () => launcher ?? options.dshBin };
}
