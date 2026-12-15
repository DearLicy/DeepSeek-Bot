import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { MANAGED_PACKAGES } from "../../engine-versions.ts";
import { computerPluginSource, type Command, type NativeStatus, type Platform } from "./plugin.ts";

const topic = "deepseek-bot/computer";
const nativeStatus = z.object({
  enabled: z.boolean(), ready: z.boolean(), phase: z.enum(["idle", "observe", "operate", "verify"]),
  accessibility: z.boolean().optional(), screenRecording: z.boolean().optional(),
  captureAvailable: z.boolean().optional(), sessionLocked: z.boolean().nullable().optional(),
  unavailable: z.boolean().optional(), recent: z.array(z.string().max(100)).max(10).optional(),
  applications: z.array(z.object({ id: z.string().regex(/^[0-9a-f]{64}$/), name: z.string().max(100) })).max(2048),
});
type Capability = { platform: Platform; helper: boolean };
export type ComputerState = Capability & NativeStatus & { busy: boolean };
type Profile = {
  workspaceId: string;
  workspace: string;
  sessions: ReadonlySet<string>;
  execute(input: Command): Promise<ComputerState>;
};
type Target = { workspaceId: string | null; workspace: string; sessionId: string | null };
const profiles = new Set<Profile>();
// 同一服务的 DSH 配置分属不同子进程。直到确认停用或原进程关闭，第二个配置不能接管桌面。
let owner: { profile: Profile; session: string } | undefined;

export function findComputer(target: Target): Profile | undefined {
  const candidates = [...profiles].filter(item => item.workspaceId === target.workspaceId &&
    item.workspace === target.workspace && !!target.sessionId && item.sessions.has(target.sessionId));
  return candidates.length === 1 ? candidates[0] : undefined;
}

export async function helperAvailable(root: string, platform: Platform, arch: string) {
  if (platform === "other" || (arch !== "arm64" && arch !== "x64")) return false;
  try {
    const folder = await realpath(root);
    const provider = platform === "macos" ? "macos" : "windows";
    const manifest = JSON.parse(await readFile(join(folder, "package.json"), "utf8"));
    if (manifest.name !== "@deepseek-ai/dsh-cua-" + provider || manifest.version !== MANAGED_PACKAGES.dsh.version) return false;
    const bin = join(folder, "native", "bin", (platform === "macos" ? "darwin-" : "win-") + arch);
    let file = join(bin, "dsh-cua-windows.exe");
    if (platform === "macos") {
      const receipt = JSON.parse(await readFile(join(bin, "current.json"), "utf8"));
      if (typeof receipt.bundle !== "string" || !/^[0-9a-f]{64}$/.test(receipt.bundle)) return false;
      file = join(bin, receipt.bundle, "DSH Computer Use.app", "Contents", "MacOS", "dsh-cua-native");
    }
    const info = await lstat(file);
    if (!info.isFile() || !info.size) return false;
    const rel = relative(folder, await realpath(file));
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return false;
    await access(file, platform === "macos" ? constants.X_OK : constants.R_OK);
    return true;
  } catch { return false; }
}

export async function computerCapability(dshBin: string): Promise<Capability> {
  const platform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "other";
  if (platform === "other") return { platform, helper: false };
  try {
    const web = createRequire(dshBin).resolve("@deepseek-ai/dsh-web-app/package.json");
    const name = platform === "macos" ? "macos" : "windows";
    const root = dirname(createRequire(web).resolve("@deepseek-ai/dsh-cua-" + name + "/package.json"));
    return { platform, helper: await helperAvailable(root, platform, process.arch) };
  } catch { return { platform, helper: false }; }
}

const unavailable = () => new Error("无法确认计算机授权状态。");
export function createWorkComputer(options: { home: string; dshBin: string }, probe = computerCapability) {
  let file = "";
  let active: Profile | undefined;
  let child: ChildProcess | undefined;
  let closed = false;
  let pending: Promise<void> = Promise.resolve();
  let capability: Capability = { platform: "other", helper: false };

  async function patch() {
    capability = await probe(options.dshBin);
    if (capability.platform === "other") return [];
    file = join(options.home, "bot-computer-" + randomUUID() + ".mjs");
    await writeFile(file, computerPluginSource(capability.platform), { flag: "wx", mode: 0o600 });
    return [{ insert: [{ id: "bot-computer-permission", name: pathToFileURL(file).href }] }];
  }

  function send(input: Command, startup = false) {
    const runner = child;
    if (!runner?.connected || closed) return Promise.reject<NativeStatus>(unavailable());
    const request = randomUUID();
    return new Promise<NativeStatus>((resolve, reject) => {
      const fail = () => { release(); reject(unavailable()); };
      const receive = (data: unknown) => {
        const reply = data as { topic?: unknown; request?: unknown; state?: unknown } | null;
        if (reply?.topic !== topic || reply.request !== request) return;
        const parsed = nativeStatus.safeParse(reply.state);
        release();
        if (!parsed.success || closed) reject(unavailable());
        else resolve(parsed.data);
      };
      const transmit = () => {
        try { runner.send({ topic, request, input }, error => { if (error) fail(); }); }
        catch { fail(); }
      };
      // Web 登录与插件挂载可能并行。只在初次只读握手时重发，绝不重发用户的授权操作。
      const retry = startup ? setInterval(transmit, 250) : undefined;
      const timer = setTimeout(fail, startup ? 8_000 : input.action === "request" ? 90_000 : 20_000);
      const release = () => {
        clearTimeout(timer);
        clearInterval(retry);
        runner.off("message", receive);
        runner.off("disconnect", fail);
        runner.off("exit", fail);
      };
      runner.on("message", receive);
      runner.once("disconnect", fail);
      runner.once("exit", fail);
      transmit();
    });
  }

  async function run(input: Command) {
    const profile = active;
    if (!profile?.sessions.has(input.sessionId) || closed) throw unavailable();
    const busy = !!owner && (owner.profile !== profile || owner.session !== input.sessionId);
    if (busy || !capability.helper) {
      if (input.action !== "status") throw unavailable();
      return { ...capability, busy, enabled: false, ready: false, phase: "idle", applications: [] } satisfies ComputerState;
    }
    if (input.action === "enable") owner = { profile, session: input.sessionId };
    if (!owner && input.action !== "status") throw unavailable();
    const state = await send(input);
    if (!state.enabled && owner?.profile === profile) owner = undefined;
    if (state.enabled && !owner) throw unavailable();
    return { ...capability, busy: false, ...state };
  }

  function detach() {
    if (active) {
      if (owner?.profile === active) owner = undefined;
      profiles.delete(active);
      active = undefined;
    }
    child?.off("exit", detach);
    child?.off("disconnect", detach);
  }

  async function attach(runner: ChildProcess, workspaceId: string, workspace: string, sessions: ReadonlySet<string>) {
    if (active || child || closed) throw unavailable();
    child = runner;
    // 仅原生平台要求授权插件应答。插件缺失或继承旧授权时，宿主关闭子进程，阻止绕开会话授权。
    if (capability.platform !== "other") {
      const initial = await send({ action: "status", sessionId: randomUUID() }, true);
      if (closed || !runner.connected || initial.enabled || initial.ready || initial.phase !== "idle") throw unavailable();
    }
    active = {
      workspaceId, workspace, sessions,
      execute(input) {
        const result = pending.then(() => run(input));
        pending = result.then(() => {}, () => {});
        return result;
      },
    };
    profiles.add(active);
    child.once("disconnect", detach);
    child.once("exit", detach);
  }

  async function close() {
    closed = true;
    detach();
    if (file) await rm(file, { force: true });
  }
  return { patch, attach, close };
}
