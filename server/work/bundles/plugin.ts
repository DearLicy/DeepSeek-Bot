/**
 * 此入口由 DSH 直接加载。只使用当前 Web 配置的官方 pluginManager，
 * 不暴露任意命令行参数、文件路径或会话登录地址。
 */
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const name = "deepseek-bot-bundles";
export const inject = ["pluginManager", "profileContext"];
export const topic = "deepseek-bot/bundles";

export type Command =
  | { kind: "list" }
  | { kind: "compatibility"; pkg: { name: string; version: string; engines?: { dsh?: string }; peerDependencies?: Record<string, string>; platforms?: string[] } }
  | { kind: "install"; name: string; version: string; sha256: string }
  | { kind: "remove" | "disable" | "enable"; name: string; version: string };
type Change = {
  application: "applied" | "restart-required" | "overridden" | "failed" | "cancelled";
  error?: { code?: string };
  packageResult?: { kind?: string };
  bundle?: string;
  version?: string;
};

type NativeRow = {
  name: string; version?: string; description?: string; installed: boolean; official: boolean; optional: boolean;
  availability: "installation" | "profile" | "missing"; enabled: boolean; removable: boolean;
  installTarget?: { spec: string; version: string };
  meta?: { description?: string | Record<string, string> };
  readOnlyReason?: string; error?: unknown; source?: string;
  rows: Array<{ rowId: string; moduleName: string; entryId?: string }>; overrides: string[];
};
interface PluginContext {
  profileContext: { home: string; name: string; installAnchor: string; packageManager?: { command: string } };
  pluginManager: {
    listBundles(options?: { names: string[] }): Promise<NativeRow[]>;
    setBundleEnabled(name: string, enabled: boolean): Promise<Change>;
    installBundle(spec: string, options: {
      enabled: boolean; saveExact: boolean; registry: string; expected: { name: string; version: string };
    }): Promise<Change>;
    removeBundle(name: string): Promise<Change>;
  };
  effect(effect: () => () => void): void;
}

const safeName = (item: string) => typeof item === "string" && item.length <= 214 &&
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(item);
const label = (value: string) => typeof value === "string" && /^[a-z0-9][a-z0-9._:-]{0,180}$/i.test(value) ? value : "原生模块";
const selectable = (row: NativeRow) => !row.readOnlyReason && row.availability !== "missing" &&
  (row.optional || row.removable) && !/cua|computer-use/i.test(row.name);
const result = (change: Change) => ({
  ok: ["applied", "restart-required"].includes(change.application) && !change.error,
  restartRequired: change.application === "restart-required",
  problem: change.packageResult?.kind ?? change.error?.code ?? change.application,
});

export async function execute(ctx: PluginContext, command: Command) {
  const profile = ctx.profileContext, manager = ctx.pluginManager;
  if (profile.name !== "web") return { ok: false };
  if (command.kind === "compatibility") {
    // 版本检查使用锁定 DSH 自身的规则，完全不读取或设置不兼容版本豁免。
    const localRequire = createRequire(profile.installAnchor);
    const boot = await import(pathToFileURL(localRequire.resolve("@deepseek-ai/dsh-app-boot")).href);
    boot.assertBundlePlatform(command.pkg.platforms, process.platform);
    return { ok: !boot.evaluatePluginCompatibility(command.pkg) };
  }
  if (command.kind === "list") {
    const archive = (row: NativeRow) => {
      const hash = row.source?.match(/([0-9a-f]{64})\.tgz$/)?.[1];
      if (hash && row.source === "file:" + join(profile.home, "bot-bundles", hash + ".tgz")) return hash;
    };
    const offer = (row: NativeRow) => {
      const target = row.installTarget;
      if (target && row.official && !row.installed && !row.error && row.availability === "missing" &&
          target.spec === row.name + "@" + target.version) return target.spec;
    };
    const description = (row: NativeRow) => {
      const text = row.meta?.description;
      return typeof text === "object" && typeof text?.zh === "string"
        ? text.zh.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 420) : undefined;
    };
    const bundles = (await manager.listBundles()).filter(row => safeName(row.name)).map(row => ({
      name: row.name, version: row.version, installed: row.installed || row.availability === "installation",
      installSpec: offer(row), description: description(row),
      official: row.official, enabled: row.enabled, editable: selectable(row), removable: row.removable,
      source: row.availability === "installation" ? "builtin" : "native", sha256: archive(row),
      rows: row.rows.map(item => ({ id: label(item.rowId), module: safeName(item.moduleName) ? item.moduleName : "原生模块", active: !!item.entryId })),
      overrides: row.overrides.map(label),
      ...(row.error || (row.availability === "missing" && !offer(row)) ? { problem: "请在原生插件页查看状态。" } : {}),
    }));
    return { ok: true, bundles };
  }
  if (!safeName(command.name) || /cua|computer-use/i.test(command.name)) return { ok: false };
  const existing = (await manager.listBundles({ names: [command.name] })).find(row => row.name === command.name);
  if (command.kind === "install") {
    if (!profile.packageManager) return { ok: false, problem: "pnpm-missing" };
    if (existing?.installed || existing?.availability === "installation" || !/^[a-f0-9]{64}$/.test(command.sha256)) return { ok: false };
    if (existing?.official && existing.installTarget?.spec !== command.name + "@" + command.version) return { ok: false };
    const file = join(profile.home, "bot-bundles", command.sha256 + ".tgz");
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024 ||
        createHash("sha256").update(await readFile(file)).digest("hex") !== command.sha256) return { ok: false };
    const installed = await manager.installBundle(file, {
      enabled: false, saveExact: true, registry: "https://registry.npmjs.org/",
      expected: { name: command.name, version: command.version },
    });
    const state = result(installed);
    return { ...state, ok: state.ok && installed.bundle === command.name && installed.version === command.version };
  }
  if (!existing || !selectable(existing) || existing.version !== command.version) return { ok: false };
  if (command.kind === "remove" && existing.removable) return result(await manager.removeBundle(command.name));
  if (command.kind === "disable" || command.kind === "enable") {
    return result(await manager.setBundleEnabled(command.name, command.kind === "enable"));
  }
  return { ok: false };
}

export function apply(ctx: PluginContext) {
  const onMessage = (message: unknown) => {
    const packet = message as { topic?: string; request?: string; input?: Command } | null;
    if (!packet || packet.topic !== topic || !packet.request || !packet.input) return;
    const reply = (state: unknown) => {
      if (process.connected) process.send?.({ topic, request: packet.request, state }, () => {});
    };
    void execute(ctx, packet.input).then(reply, () => reply({ ok: false }));
  };
  process.on("message", onMessage);
  ctx.effect(() => () => { process.off("message", onMessage); });
}
