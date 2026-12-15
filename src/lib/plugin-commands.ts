import type { PluginSnapshot } from "../../shared/plugins/types.ts";
import type { ServerLink } from "./relay-server";

const hosts = new WeakMap<ServerLink, number>();
let next = 0;

/** 配对链路只保留渲染期编号，切换设备时即使同名助手和线程也不会共享引用。 */
export function extensionContext(host: ServerLink | null, bot: string, thread: string, refresh = 0) {
  if (host && !hosts.has(host)) hosts.set(host, ++next);
  return JSON.stringify([host && hosts.get(host), bot, thread, refresh]);
}

export function pluginDirectoryPath(botId: string, threadId: string) {
  return "/api/plugins/bots/" + encodeURIComponent(botId) + "/threads/" + encodeURIComponent(threadId);
}

export type PluginCommandTarget = {
  context: string; workspace?: string; revision: number;
  plugin: string; version: string; command: number; slash: string;
};
export type PluginSlashCommand = {
  kind: "plugin"; id: string; label: `/${string}`; description: string; target: PluginCommandTarget;
};

/** 仅列出宿主判定为已授权且可以执行的指令，不把模板或配置带入菜单。 */
export function pluginCommands(snapshot: PluginSnapshot, context: string): PluginSlashCommand[] {
  const available = new Set(snapshot.available);
  const result: PluginSlashCommand[] = [];
  for (const { plugin, enabled } of snapshot.installed) {
    if (!enabled || !available.has(plugin.id)) continue;
    plugin.commands.forEach(({ slash, label }, command) => {
      if (slash) result.push({
        kind: "plugin", id: slash, label: `/${slash}`,
        description: plugin.name + " · " + label,
        target: {
          context, revision: snapshot.revision, workspace: snapshot.workspace,
          plugin: plugin.id, version: plugin.version, command, slash,
        },
      });
    });
  }
  return result;
}

export function currentPluginCommand(target: PluginCommandTarget, snapshot: PluginSnapshot, host: ServerLink | null) {
  if (target.context !== extensionContext(host, snapshot.botId, snapshot.threadId) || target.revision !== snapshot.revision ||
    target.workspace !== snapshot.workspace || !snapshot.available.includes(target.plugin)) return false;
  const row = snapshot.installed.find(item => item.enabled && item.plugin.id === target.plugin);
  return !!row && row.plugin.version === target.version && row.plugin.commands[target.command]?.slash === target.slash;
}
