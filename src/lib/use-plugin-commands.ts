import { useEffect, useState } from "react";
import type { PluginSnapshot } from "../../shared/plugins/types.ts";
import { api } from "@/state/api";
import { isNewChatThread } from "@/state/new-chat";
import { extensionContext, pluginCommands, pluginDirectoryPath, type PluginSlashCommand } from "./plugin-commands";
import { relayLink } from "./relay-server";
import { useOwnerOrAdmin } from "./use-owner-or-admin";

const none: PluginSlashCommand[] = [];

/** 仅单聊输入框打开斜线菜单时读取。关闭菜单、切换设备或会话立即作废旧指令。 */
export function usePluginCommands(botId: string | undefined, threadId: string, active: boolean) {
  const owner = useOwnerOrAdmin();
  const host = relayLink();
  // 已配对网页只有会话权限，不能替个人服务查询已安装的扩展。
  const paired = import.meta.env.VITE_DEEPSEEK_PAGES === "1" && !host?.localPages;
  const path = !paired && owner && active && botId && threadId && !isNewChatThread(threadId)
    ? pluginDirectoryPath(botId, threadId) : undefined;
  const context = path && botId ? extensionContext(host, botId, threadId) : "";
  const [menu, setMenu] = useState<{ context: string; list: PluginSlashCommand[] }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    void api<PluginSnapshot>(path, { signal: controller.signal, timeoutMs: 10_000 }).then(snapshot => {
      if (controller.signal.aborted || relayLink() !== host || snapshot.botId !== botId || snapshot.threadId !== threadId) return;
      setMenu({ context, list: pluginCommands(snapshot, context) });
    }).catch(() => { /* 扩展不可用时，保留原有指令和技能菜单。 */ });
    return () => { controller.abort(); setMenu(undefined); };
  }, [host, path, context, botId, threadId]);
  return menu?.context === context ? menu.list : none;
}
