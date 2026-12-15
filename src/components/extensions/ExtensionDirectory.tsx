import { useState } from "react";
import { cn } from "@/lib/cn";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { isLocalPages, isPagesBuild } from "@/pages-pair/client";
import { relayLink } from "@/lib/relay-server";
import { useStoreSelector } from "@/state/store-select";
import type { Bot } from "@/state/store";
import { Select } from "../Select";
import { ExtensionNotice } from "./ExtensionRows";
import { ExtensionPairing } from "./ExtensionPairing";
import { BotExtensions } from "./BotExtensions";
import { NativeBundles } from "./NativeBundles";
import { extensionContext } from "@/lib/plugin-commands";
import { isPlaceId } from "../../../shared/place-ids";
import { isNewChatThread } from "@/state/new-chat";

type Props = { bots: Bot[]; refresh: number; search: string; onClose: () => void };

export default function ExtensionDirectory({ bots, refresh, search, onClose }: Props) {
  const owner = useOwnerOrAdmin();
  const selected = useStoreSelector(state => state.selectedId);
  const shortcut = useStoreSelector(state => state.pluginCommand);
  const eligible = bots.filter(bot => !bot.hidden && !bot.movedTo && bot.id && !isPlaceId(bot.id) && bot.threadId && !isNewChatThread(bot.threadId));
  const [chosen, choose] = useState("");
  const [native, setNative] = useState(false);
  const bot = eligible.find(item => item.id === (chosen || selected)) ?? eligible[0];
  const host = relayLink();
  if (isPagesBuild() && !isLocalPages()) {
    return <ExtensionNotice>当前已配对。请在个人自托管服务上管理扩展和 DSH 原生包。</ExtensionNotice>;
  }
  if (owner === null) return <ExtensionNotice busy>正在确认设备授权…</ExtensionNotice>;
  if (!owner) return <ExtensionNotice>请由设备所有者或管理员管理扩展。</ExtensionNotice>;
  if (!bot) return <ExtensionNotice>请先选择一位助手并打开对话。</ExtensionNotice>;
  return (
    <section data-extension-directory="" className="@container flex min-w-0 flex-col gap-3 text-[13px] text-ink">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="扩展类型">
          {(["助手扩展", "DSH 原生包"] as const).map((label, i) =>
            <button key={label} type="button" data-extension-kind={i === 0 ? "bot" : "dsh"} onClick={() => setNative(i === 1)}
              aria-pressed={native === (i === 1)} className={cn("rounded-lg px-2.5 py-1.5 font-medium", native === (i === 1)
                ? "bg-control text-ink" : "text-ink-secondary hover:bg-control/50 hover:text-ink")}>{label}</button>)}
        </div>
        <Select aria-label="使用扩展的助手" value={bot.id} onChange={e => choose(e.target.value)} variant="pill" size="sm" className="max-w-full w-44">
          {eligible.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Select>
      </div>
      <div key={extensionContext(host, bot.id, bot.threadId, refresh)}>
        {native && isLocalPages() ? <ExtensionPairing onLeave={onClose} />
          : native ? <NativeBundles host={host} bot={bot} search={search} onClose={onClose} />
          : <BotExtensions host={host} bots={eligible} bot={bot} search={search} onClose={onClose} shortcut={shortcut} />}
      </div>
    </section>
  );
}
