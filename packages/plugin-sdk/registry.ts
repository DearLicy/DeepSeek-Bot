import { catalog } from "./catalog.ts";
import { checkedSource, type Source } from "./directory.ts";
import { check, configure, definePlugin, isNewer, readJson, record, render, text, validatePlugin, type Plugin } from "./manifest.ts";

export type Scope = { bot?: string; workspace?: string };
export type Release = { plugin: Plugin; config: Record<string, string>; source?: Source };
export type Installation = Release & { enabled: boolean; scope?: Scope; pinned?: boolean; previous?: Release };
export type Registry = Installation[];
export type Shortcut = { id: string; pluginId: string; label: string; target: "draft" | "work"; text: string };
export const MAX_REGISTRY_BYTES = 4 * 1024 * 1024;
const MAX_PLUGINS = 64;

function readScope(scope: unknown): Scope {
  record(scope, ["bot", "workspace"]);
  if (scope.bot !== undefined) text(scope.bot, "Bot 标识", 128);
  if (scope.workspace !== undefined) text(scope.workspace, "工作区", 4096);
  return { ...scope } as Scope;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return "{" + keys.map(key => JSON.stringify(key) + ":" + canonical((value as Record<string, unknown>)[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function protectBuiltin(plugin: Plugin, source?: Source) {
  const builtin = catalog.find(item => item.id === plugin.id);
  if (builtin) check(!source && canonical(plugin) === canonical(builtin), "内置插件只能从程序内安装，无法被同名清单覆盖");
}

function intersects(a: Scope = {}, b: Scope = {}) {
  return (!a.bot || !b.bot || a.bot === b.bot) && (!a.workspace || !b.workspace || a.workspace === b.workspace);
}

function validateGraph(registry: Registry) {
  check(registry.length <= MAX_PLUGINS, "最多安装 64 个插件");
  const byId = new Map(registry.map(row => [row.plugin.id, row]));
  check(byId.size === registry.length, "已安装的插件 ID 重复");
  const visiting = new Set<string>(), checked = new Set<string>();
  function visit({ plugin, enabled, scope }: Installation) {
    check(!visiting.has(plugin.id), "循环依赖涉及 " + plugin.id);
    if (checked.has(plugin.id)) return;
    visiting.add(plugin.id);
    for (const { id, minVersion } of plugin.requires ?? []) {
      const dep = byId.get(id);
      check(dep && !isNewer(minVersion, dep.plugin.version), plugin.name + " 需要安装 " + id + " ≥ " + minVersion);
      check(!enabled || dep.enabled, plugin.name + " 需要启用 " + dep.plugin.name);
      check(!enabled || ((!dep.scope?.bot || dep.scope.bot === scope?.bot) &&
        (!dep.scope?.workspace || dep.scope.workspace === scope?.workspace)),
        plugin.name + " 的启用范围超出了依赖「" + dep.plugin.name + "」的范围");
      visit(dep);
    }
    if (enabled) {
      const names = new Set(plugin.commands.map(cmd => cmd.slash).filter(Boolean));
      for (const other of registry) {
        if (other.plugin.id === plugin.id || !other.enabled || !intersects(scope, other.scope)) continue;
        check(!plugin.conflicts?.includes(other.plugin.id), plugin.name + " 与 " + other.plugin.name + " 存在冲突");
        check(!other.plugin.commands.some(cmd => cmd.slash && names.has(cmd.slash)), "相同范围内的快捷命令重复");
      }
    }
    visiting.delete(plugin.id);
    checked.add(plugin.id);
  }
  registry.forEach(visit);
  check(new TextEncoder().encode(JSON.stringify(registry)).length <= MAX_REGISTRY_BYTES, "插件列表超出存储限制");
  return registry;
}

function readRelease(item: Record<string, unknown>): Release {
  validatePlugin(item.plugin);
  const plugin = item.plugin;
  const source = item.source === undefined ? undefined : checkedSource(item.source);
  protectBuiltin(plugin, source);
  record(item.config, (plugin.settings ?? []).map(({ key }) => key));
  const config = configure(plugin.settings, item.config as Record<string, string>);
  for (const command of plugin.commands) render(command, config);
  for (const preset of plugin.presets ?? []) render(plugin.commands[preset.command], config, preset.values);
  return { plugin, config, ...(source ? { source } : {}) };
}

export function restore(raw: string): Registry {
  check(typeof raw === "string" && new TextEncoder().encode(raw).length <= MAX_REGISTRY_BYTES, "本地插件列表超出存储限制");
  const items = readJson(raw, "本地插件列表格式无效");
  check(Array.isArray(items) && items.length <= MAX_PLUGINS, "无效的本地插件列表");
  return validateGraph(items.map((item: unknown) => {
    record(item, ["plugin", "enabled", "config", "scope", "source", "pinned", "previous"]);
    check(typeof item.enabled === "boolean", "无效的插件启用状态");
    const row: Installation = { ...readRelease(item), enabled: item.enabled };
    if (item.pinned !== undefined) {
      check(typeof item.pinned === "boolean", "无效的版本锁定状态");
      row.pinned = item.pinned;
    }
    if (item.scope !== undefined) row.scope = readScope(item.scope);
    if (item.previous !== undefined) {
      record(item.previous, ["plugin", "config", "source"]);
      const previous = readRelease(item.previous);
      check(previous.plugin.id === row.plugin.id && previous.plugin.author === row.plugin.author &&
        previous.source?.index === row.source?.index && isNewer(row.plugin.version, previous.plugin.version), "旧版本快照无效");
      row.previous = previous;
    }
    return row;
  }));
}

function migrate(plugin: Plugin, previous: Installation | undefined) {
  if (!previous) return configure(plugin.settings);
  const values: Record<string, string> = {};
  const rules = new Map(plugin.migrations?.map(item => [item.to, item]));
  for (const { key } of plugin.settings ?? []) {
    const rule = rules.get(key);
    const from = rule && Object.hasOwn(previous.config, rule.from) ? rule.from : key;
    if (!Object.hasOwn(previous.config, from)) continue;
    const value = previous.config[from];
    values[key] = rule?.values && Object.hasOwn(rule.values, value) ? rule.values[value] : value;
  }
  return configure(plugin.settings, values);
}

export function install(registry: Registry, plugin: Plugin): Registry {
  return installFrom(registry, plugin);
}

export function installFrom(registry: Registry, plugin: Plugin, source?: Source, scope?: Scope): Registry {
  const manifest = definePlugin(plugin);
  const origin = source === undefined ? undefined : checkedSource(source);
  protectBuiltin(manifest, origin);
  const binding = scope === undefined ? undefined : readScope(scope);
  const previous = registry.find(row => row.plugin.id === manifest.id);
  if (previous) {
    check(!previous.pinned, "此版本已锁定，更新前请先解锁");
    check(previous.source?.index === origin?.index, "插件来源不同。请先卸载旧版本再更换来源。");
    check(isNewer(manifest.version, previous.plugin.version), "已安装相同或更新的版本");
    check(manifest.author === previous.plugin.author, "新清单的作者与已安装版本不一致");
  }
  const release = readRelease({ plugin: manifest, config: migrate(manifest, previous), source: origin });
  const item: Installation = { ...release, enabled: previous?.enabled ?? true };
  if (previous) {
    item.previous = { plugin: previous.plugin, config: previous.config, ...(previous.source && { source: previous.source }) };
    if (previous.scope) item.scope = previous.scope;
  } else if (binding) item.scope = binding;
  return validateGraph(previous ? registry.map(row => row === previous ? item : row) : [...registry, item]);
}

function modify(registry: Registry, id: string, action: (item: Installation) => Installation): Registry {
  const current = registry.find(row => row.plugin.id === id);
  check(current, "插件未安装");
  return validateGraph(registry.map(row => row === current ? action(current) : row));
}

export function setScope(registry: Registry, id: string, scope: Scope): Registry {
  return modify(registry, id, row => ({ ...row, scope: readScope(scope) }));
}

export function pin(registry: Registry, id: string, pinned: boolean): Registry {
  check(typeof pinned === "boolean", "无效的版本锁定状态");
  return modify(registry, id, row => ({ ...row, pinned }));
}

export function rollback(registry: Registry, id: string): Registry {
  return modify(registry, id, row => {
    check(row.previous, "没有可回滚的版本");
    check(!row.pinned, "此版本已锁定，回滚前请先解锁");
    return { ...row.previous, enabled: row.enabled, ...(row.scope && { scope: row.scope }) };
  });
}

export function change(registry: Registry, id: string, action: "remove" | "enable" | "disable" | Record<string, string>): Registry {
  const current = registry.find(item => item.plugin.id === id);
  check(current, "插件未安装");
  check(action === "remove" || action === "enable" || action === "disable" ||
    (action && typeof action === "object" && !Array.isArray(action)), "无效的插件操作");
  if (action === "remove" || action === "disable") {
    const dependent = registry.find(row => (action === "remove" || row.enabled) && row.plugin.requires?.some(dep => dep.id === id));
    check(!dependent, "请先" + (action === "remove" ? "卸载" : "停用") + "「" + dependent?.plugin.name + "」");
  }
  if (action === "remove") return validateGraph(registry.filter(row => row !== current));
  if (typeof action === "string") return modify(registry, id, row => ({ ...row, enabled: action === "enable" }));
  record(action, (current.plugin.settings ?? []).map(field => field.key));
  const release = readRelease({ ...current, config: { ...current.config, ...action } });
  return modify(registry, id, row => ({ ...row, config: release.config }));
}

export function enabledFor(row: Installation, current: Scope): boolean {
  return row.enabled && (!row.scope?.bot || row.scope.bot === current.bot) &&
    (!row.scope?.workspace || row.scope.workspace === current.workspace);
}

export function previewCommand(row: Installation, command: number, values?: Record<string, string>): Shortcut & { steps: string[] } {
  const { plugin, config } = row;
  check(Number.isInteger(command) && command >= 0 && command < plugin.commands.length, "请指定有效的指令编号");
  const cmd = plugin.commands[command];
  return { id: plugin.id + ":" + command, pluginId: plugin.id, label: cmd.label, target: cmd.target,
    ...render(cmd, configure(plugin.settings, config), values) };
}

export function shortcuts(registry: Registry, current: Scope = {}): Shortcut[] {
  return registry.filter(row => enabledFor(row, current)).flatMap(row => row.plugin.commands.map((_, index) => {
    const { steps: _steps, ...shortcut } = previewCommand(row, index);
    return shortcut;
  }));
}
