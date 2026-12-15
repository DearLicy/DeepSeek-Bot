import {
  catalog, change, enabledFor, fetchIndex, fetchRelease, installFrom, isBuiltin, normalizeSources,
  parsePlugin, permissionsFor, pin, rollback, setScope, sha256, supportsPlatform,
  type Installation, type Plugin, type Registry, type Scope, type Source,
} from "../../packages/plugin-sdk/index.ts";
import { renderAction } from "./execution.ts";
import { conflict, parseRequest, PluginFailure, publicIndex, readState, rejectSecrets, sdk, type Persisted, type SecretCheck } from "./validation.ts";
import type { PluginAction, PluginHost, PluginResponse, PluginResult, PluginSnapshot } from "./types.ts";

export interface PluginStorage {
  read(): Promise<string | null>;
  /** 版本比较和写入必须在同一数据库操作中进行。 */
  replace(expected: string | null, next: string, authorized: () => boolean): Promise<boolean>;
}
export type PluginContext = {
  owner: string;
  botId: string;
  threadId: string;
  workspace?: string;
  authorized: () => boolean;
};
type Options = {
  storage: PluginStorage;
  host: PluginHost;
  request: typeof fetch;
  secret?: SecretCheck;
  now?: () => number;
};
type Update = (registry: Registry) => Registry;
type Pending = {
  context: string;
  stateHash: string;
  expires: number;
  apply?: Update;
  result?: PluginResult;
};
type Import = Extract<PluginAction, { type: "install" | "download" | "import" }>;

const encoder = new TextEncoder();
const checksum = (raw: string) => sha256(encoder.encode(raw));
const missing = () => new PluginFailure(404, "没有找到该扩展或版本，请刷新目录后重试。");
const disabled = () => new PluginFailure(403, "请先启用并将该扩展绑定到当前助手和工作区。");
const noSource = () => new PluginFailure(400, "请先添加此 HTTPS 目录。");

function row(registry: Registry, id: string) {
  const found = registry.find(item => item.plugin.id === id);
  if (!found) throw missing();
  return found;
}

function bind(ctx: PluginContext, workspace = false): Scope {
  if (workspace && !ctx.workspace) throw new PluginFailure(409, "请先在工作模式中确认当前工作区。");
  return { bot: ctx.botId, ...(workspace && { workspace: ctx.workspace }) };
}

function checkAccess(ctx: PluginContext) {
  if (!ctx.authorized()) throw new PluginFailure(403, "当前设备或会话没有扩展管理权限。");
}

function sourceName(item: Installation) {
  return item.source?.index ?? (isBuiltin(item.plugin.id) ? "内置目录" : "本地清单");
}

function trustedIndex(raw: string, sources: string[]) {
  const index = sdk(() => publicIndex(raw));
  if (!sources.includes(index)) throw noSource();
  return index;
}

function changeSources(sources: string[], registry: Registry, action: Extract<PluginAction, { type: "source" }>, secret?: SecretCheck) {
  const index = sdk(() => publicIndex(action.index, secret));
  if (action.remove) {
    if (!sources.includes(index)) throw noSource();
    if (registry.some(item => item.source?.index === index)) {
      throw new PluginFailure(409, "该目录仍有已安装的扩展，请先卸载相关扩展。");
    }
    return sources.filter(item => item !== index);
  }
  return sdk(() => normalizeSources([...sources, index]));
}

export function createPluginStore({ storage, host, request, secret, now = Date.now }: Options) {
  const platform = host === "browser" ? "pages" : host;
  const pending = new Map<string, Pending>();
  const compatible = (plugin: Plugin) => supportsPlatform(plugin, platform);
  // SDK 已校验依赖图、版本和作用域。共享数据目录在不同宿主打开时还需检查每层依赖的平台。
  function available(registry: Registry, ctx: PluginContext) {
    const byId = new Map(registry.map(item => [item.plugin.id, item]));
    const checked = new Map<string, boolean>();
    function allows(id: string): boolean {
      const known = checked.get(id);
      if (known !== undefined) return known;
      const item = byId.get(id);
      const applies = !!item && compatible(item.plugin) &&
        enabledFor(item, { bot: ctx.botId, workspace: ctx.workspace }) &&
        (item.plugin.requires ?? []).every(dep => allows(dep.id));
      checked.set(id, applies);
      return applies;
    }
    return [...byId.keys()].filter(allows);
  }

  function snapshot(ctx: PluginContext, state: Persisted): PluginSnapshot {
    checkAccess(ctx);
    return {
      revision: state.revision, host, botId: ctx.botId, threadId: ctx.threadId,
      ...(ctx.workspace && { workspace: ctx.workspace }),
      builtin: structuredClone(catalog), sources: state.sources, installed: state.installed,
      available: available(state.installed, ctx),
    };
  }

  // 服务器注入固定到公网地址的 HTTPS 读取器，纯网页沿用 SDK 无凭据、禁重定向的请求。
  async function directory(ctx: PluginContext, index: string) {
    checkAccess(ctx);
    const entries = await fetchIndex(index, request).catch(() => {
      throw new PluginFailure(502, "无法读取扩展目录，请检查目录格式、网络和跨域权限。");
    });
    checkAccess(ctx);
    rejectSecrets(entries, secret);
    return entries.filter(entry => !isBuiltin(entry.id));
  }

  async function incoming(ctx: PluginContext, action: Import, sources: string[]): Promise<{ plugin: Plugin; source?: Source; sha256: string }> {
    if (action.type === "install") {
      const plugin = catalog.find(item => item.id === action.id);
      if (!plugin) throw missing();
      return { plugin, sha256: await checksum(JSON.stringify(plugin)) };
    }
    if (action.type === "import") {
      const plugin = sdk(() => parsePlugin(action.manifest));
      rejectSecrets(plugin, secret);
      if (isBuiltin(plugin.id)) throw new PluginFailure(400, "内置标识不能用于外部扩展。");
      return { plugin, sha256: await checksum(action.manifest) };
    }
    const index = trustedIndex(action.index, sources);
    const releases = await directory(ctx, index);
    const release = releases.find(item => item.id === action.id && item.version === action.version);
    if (!release) throw missing();
    if (release.sha256 !== action.sha256) throw new PluginFailure(409, "目录摘要已变化，请重新检查来源和版本。");
    const plugin = await fetchRelease(index, release, request).catch(() => {
      throw new PluginFailure(502, "未能获取符合目录大小、摘要和声明的清单，已取消安装。");
    });
    checkAccess(ctx);
    return { plugin, source: { index, sha256: release.sha256 }, sha256: release.sha256 };
  }

  async function read(ctx: PluginContext) {
    checkAccess(ctx);
    return snapshot(ctx, readState(await storage.read(), secret));
  }

  async function submit(ctx: PluginContext, body: unknown): Promise<PluginResponse> {
    checkAccess(ctx);
    const { revision, action } = parseRequest(body, secret);
    const raw = await storage.read();
    checkAccess(ctx);
    const state = readState(raw, secret);
    const { installed, sources } = state;
    if (state.revision !== revision) throw conflict();
    const context = JSON.stringify([ctx.owner, ctx.botId, ctx.threadId, ctx.workspace, revision]);
    for (const [id, item] of pending) if (item.expires <= now()) pending.delete(id);

    async function save(registry: Registry, nextSources = sources): Promise<PluginResponse> {
      const encoded = JSON.stringify({ format: 1, revision: revision + 1, sources: nextSources, installed: registry });
      const next = readState(encoded, secret);
      checkAccess(ctx);
      if (!await storage.replace(raw, encoded, ctx.authorized)) throw conflict();
      return { snapshot: snapshot(ctx, next) };
    }

    async function preview(
      title: string, item: Installation, options: { apply?: Update; result?: PluginResult; digest?: string },
    ): Promise<PluginResponse> {
      if (!compatible(item.plugin)) throw new PluginFailure(409, "该扩展未声明支持当前平台，请切换到相应的宿主。");
      rejectSecrets(item, secret);
      if (options.result) rejectSecrets(options.result, secret);
      const digest = options.digest ?? item.source?.sha256 ?? await checksum(JSON.stringify(item.plugin));
      const stateHash = await checksum(raw ?? "");
      checkAccess(ctx);
      if (raw !== await storage.read()) throw conflict();
      const token = crypto.randomUUID();
      const copy = options.result && structuredClone(options.result);
      while (pending.size >= 32) pending.delete(pending.keys().next().value!);
      pending.set(token, { context, stateHash, expires: now() + 300_000, apply: options.apply, result: copy });
      return { snapshot: snapshot(ctx, state), preview: {
        token, title, plugin: structuredClone(item.plugin), permissions: permissionsFor(item.plugin),
        source: sourceName(item), sha256: digest, config: { ...item.config }, result: options.result,
      } };
    }

    if (action.type === "confirm") {
      const held = pending.get(action.token);
      if (!held || held.context !== context || held.expires <= now()) throw conflict();
      pending.delete(action.token);
      if (held.stateHash !== await checksum(raw ?? "") || raw !== await storage.read()) throw conflict();
      checkAccess(ctx);
      if (held.apply) return save(sdk(() => held.apply!(installed)));
      if (!held.result) throw conflict();
      rejectSecrets(held.result, secret);
      return { snapshot: snapshot(ctx, state), result: held.result };
    }
    if (action.type === "source") return save(installed, changeSources(sources, installed, action, secret));
    if (action.type === "catalog") {
      const releases = await directory(ctx, trustedIndex(action.index, sources));
      if (raw !== await storage.read()) throw conflict();
      return { snapshot: snapshot(ctx, state), releases: releases.map(({ id, name, version, description, author, sha256 }) =>
        ({ id, name, version, description, author, sha256 })) };
    }
    if (action.type === "install" || action.type === "download" || action.type === "import") {
      const { plugin, source, sha256 } = await incoming(ctx, action, sources);
      const current = installed.find(item => item.plugin.id === plugin.id);
      const scope = current?.scope ?? bind(ctx, action.workspace);
      const apply = (registry: Registry) => installFrom(registry, plugin, source, scope);
      const next = row(sdk(() => apply(installed)), plugin.id);
      return preview(current ? "确认升级扩展" : "确认安装扩展", next, { apply, digest: sha256 });
    }
    const current = row(installed, action.id);
    switch (action.type) {
      case "rollback": {
        const apply = (registry: Registry) => rollback(registry, action.id);
        const next = row(sdk(() => apply(installed)), action.id);
        return preview("确认回滚扩展", next, { apply });
      }
      case "pin": return save(sdk(() => pin(installed, action.id, action.pinned)));
      case "bind": return save(sdk(() => setScope(installed, action.id, bind(ctx, action.workspace))));
      case "enable":
        if (action.enabled && !compatible(current.plugin)) throw disabled();
        return save(sdk(() => change(installed, action.id, action.enabled ? "enable" : "disable")));
      case "remove": return save(sdk(() => change(installed, action.id, "remove")));
      case "configure": {
        const known = new Set(current.plugin.settings?.map(field => field.key));
        if (Object.keys(action.config).some(key => !known.has(key))) throw new PluginFailure(400, "扩展未声明此设置项。");
        return save(sdk(() => change(installed, action.id, action.config)));
      }
      default: {
        if (!available(installed, ctx).includes(current.plugin.id)) throw disabled();
        const result = renderAction(current, action);
        return preview("预览扩展操作", current, { result });
      }
    }
  }

  return { read, submit, clear: () => pending.clear() };
}
