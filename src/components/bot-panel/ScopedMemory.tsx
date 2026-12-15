import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { History, Users } from "lucide-react";
import { memoryLabels, type MemoryAction, type ScopeChange, type ScopedNotes, type ScopeRecord, type ScopeRequest } from "../../../shared/memory-scopes";
import { relayLink } from "@/lib/relay-server";
import type { Bot } from "@/state/store";
import { api, ApiError } from "@/state/api";
import { MemoryText } from "./MemoryText";
import { BotSwitch, TrashButton } from "./rows";

type MemoryBot = Pick<Bot, "id" | "threadId" | "color" | "busy">;
const actionText: Record<MemoryAction, string> = {
  save: "保存", erase: "清空", enable: "启用", disable: "停用", share: "共享", revoke: "取消共享", external: "内容变更",
};
const quiet = "inline-flex min-h-7 items-center gap-1 rounded-md px-1.5 text-[12px] text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50";
const labels = { global: "所有 Bot 的个人对话", project: "同一已确认工作区的个人对话", bot: "此 Bot 的个人对话", thread: "仅此会话" };

function ScopeField({ row, bot, data, save, advanced }: {
  row: ScopeRecord;
  bot: MemoryBot;
  data: ScopedNotes;
  save: (request: ScopeRequest) => Promise<ScopeRecord>;
  advanced: boolean;
}) {
  const { scope, revision, doc, enabled, shares, changes } = row;
  const label = memoryLabels[scope];
  const [panel, setPanel] = useState<"share" | "history" | null>(null);
  const [channelId, setChannel] = useState("");
  const [excerpt, setExcerpt] = useState("");
  const [busy, setBusy] = useState(false);
  const target = data.channels.find(channel => channel.id === channelId);
  const editingElsewhere = scope === "bot" && advanced;
  const onAction = async (change: ScopeChange) => {
    setBusy(true);
    try {
      await save({ scope, revision, ...change });
      if (change.action === "share" || change.action === "erase") setExcerpt("");
    } catch { /* 由所在的记忆面板显示可恢复的错误。 */ }
    finally { setBusy(false); }
  };
  const controls = <span className="ml-auto flex shrink-0 items-center gap-1">
    <button type="button" className={quiet} aria-label={label + "变更记录"} aria-expanded={panel === "history"}
      onClick={() => setPanel(panel === "history" ? null : "history")}><History size={14} /></button>
    {data.channels.length > 0 && <button type="button" aria-label={"共享" + label} aria-expanded={panel === "share"} className={quiet}
      disabled={!enabled || !doc.text.trim()} onClick={() => setPanel(panel === "share" ? null : "share")}>
      <Users size={14} />{shares.length || null}
    </button>}
    {!editingElsewhere && <TrashButton disabled={busy || !doc.text} label={"清空" + label} onClick={() => {
      if (window.confirm("确定清空" + label + "并撤销相关频道授权吗？" + (scope === "bot" ? "原有 Bot 变更记录会保留。" : ""))) {
        void onAction({ action: "erase" });
      }
    }} />}
    <BotSwitch compact checked={enabled} color={bot.color} disabled={busy} aria-label={"使用" + label}
      onClick={() => void onAction({ action: enabled ? "disable" : "enable" })} />
  </span>;
  return <div data-notes-scope={scope} className="min-w-0">
    {editingElsewhere ? <div className="flex items-center px-3.5 text-[12px] font-medium text-ink-tertiary">{label}{controls}</div> :
      <MemoryText attr={scope === "bot" ? "everywhere" : scope} label={label} doc={doc} placeholder="添加记忆"
        controls={controls} onSelection={value => { if (value) setExcerpt(value.slice(0, 2048)); }}
        save={async (text, expectedHash) => {
          if (expectedHash !== doc.hash) throw new Error("记忆已改变，草稿仍保留在输入框。");
          setBusy(true);
          try {
            const current = await save({ scope, revision, action: "save", text });
            return { ok: true, doc: current.doc };
          } finally { setBusy(false); }
        }} />}
    <div className="px-3.5 text-[12px] leading-relaxed text-ink-tertiary">
      {enabled ? labels[scope] : "已停用，保留笔记供查看和编辑"}{scope === "project" && data.project && <span className="break-all"> · {data.project}</span>}
    </div>
    {panel === "history" && <div className="mt-1 space-y-1 px-3.5 text-[12px] text-ink-secondary" aria-label={label + "变更记录"}>
      {!changes.length ? "暂无变更记录" : changes.map((item, index) =>
        <div key={index} className="flex flex-wrap gap-x-2">
          <time dateTime={new Date(item.at).toISOString()}>{new Date(item.at).toLocaleString("zh-CN")}</time>
          <span>{actionText[item.action]} · {item.source}{item.channel ? " · " + item.channel : ""}</span>
        </div>)}
    </div>}
    {panel === "share" && enabled && <div className="mx-3.5 mt-2 space-y-2 rounded-lg bg-control p-2.5 text-[13px] text-ink">
      {shares.map(grant => <div key={grant.channelId} className="flex items-center gap-2">
        <div className="min-w-0 flex-1 break-words whitespace-pre-wrap">
          <span className="block text-[12px] text-ink-secondary">{data.channels.find(item => item.id === grant.channelId)?.name}</span>
          {grant.excerpt}
        </div>
        <button className={quiet} type="button" disabled={busy} onClick={() => void onAction({ action: "revoke", channelId: grant.channelId })}>取消共享</button>
      </div>)}
      <p className="text-[12px] text-ink-secondary">只共享下方选中的原文。更改记忆、停用或频道成员变更后，需要重新授权。已发送的消息会保留。</p>
      <select value={channelId} onChange={event => setChannel(event.target.value)} aria-label="选择共享频道"
        className="w-full rounded-md bg-card px-2 py-1.5 text-ink">
        <option value="">选择频道</option>
        {data.channels.map(channel => <option key={channel.id} value={channel.id}>{channel.name}（{channel.count} 位成员）</option>)}
      </select>
      <textarea className="block w-full rounded-md bg-card px-2 py-1.5 text-ink placeholder:text-ink-tertiary" rows={3} maxLength={2048}
        aria-label="要共享的原文" placeholder="选中上方记忆文字或粘贴其中的一段" value={excerpt} onChange={event => setExcerpt(event.target.value)} />
      <button type="button" className="rounded-md bg-card px-2.5 py-1.5 font-medium hover:bg-raised-hover disabled:opacity-50"
        disabled={busy || !target || !excerpt.trim() || !doc.text.includes(excerpt.trim())}
        onClick={() => { if (target) void onAction({ action: "share", channelId, audience: target.audience, excerpt }); }}>确认共享</button>
    </div>}
  </div>;
}

/** 老宿主和团队成员仍使用原来的记忆界面。宿主切换后旧草稿不能发往新设备。 */
export function ScopedMemoryFields({ bot, children, advanced = false }: {
  bot: MemoryBot;
  children: ReactNode;
  advanced?: boolean;
}) {
  const path = "/api/work/bots/" + encodeURIComponent(bot.id) + "/threads/" + encodeURIComponent(bot.threadId) + "/memory";
  const [data, setData] = useState<ScopedNotes | null>(null);
  const [warning, warn] = useState("");
  const [reload, setReload] = useState(0);
  const [link] = useState(() => relayLink());
  const active = useRef(true);
  const sequence = useRef(0);
  const refresh = useCallback(async (reset = false) => {
    if (!bot.threadId || !bot.id || bot.threadId.startsWith("new-chat-")) return;
    const id = ++sequence.current;
    try {
      if (link !== relayLink()) throw new Error();
      const value = await api<ScopedNotes>(path);
      if (active.current && id === sequence.current && link === relayLink() && Array.isArray(value?.scopes) && Array.isArray(value.channels)) {
        setData(value);
        if (reset) setReload(previous => previous + 1);
        warn("");
      }
    } catch {
      if (active.current && id === sequence.current) warn("暂时无法刷新记忆。");
    }
  }, [path, link, bot.id, bot.threadId]);
  useEffect(() => {
    active.current = true;
    void refresh();
    return () => { active.current = false; };
  }, [refresh, bot.busy]);

  const save = async (request: ScopeRequest) => {
    try {
      if (link !== relayLink()) throw new Error();
      const id = ++sequence.current;
      const value = await api<ScopedNotes>(path, { method: "PATCH", body: JSON.stringify(request) });
      const row = value.scopes.find(item => item.scope === request.scope);
      if (!row || link !== relayLink()) throw new Error();
      if (active.current && id === sequence.current) {
        setData(value);
        warn("");
      }
      return row;
    } catch (error) {
      if (active.current) warn(error instanceof ApiError && error.status === 409
        ? "记忆或工作区已变更，请先复制草稿，再重新载入。"
        : "未能更新记忆，请确认当前设备和会话后重试。");
      throw error;
    }
  };

  if (!data) return <>{children}</>;
  return <>
    {warning && <div role="alert" className="px-3.5 text-[13px] text-warning">
      {warning}<button type="button" className={quiet} onClick={() => void refresh(true)}>重新载入</button>
    </div>}
    {data.scopes.map(row => <ScopeField key={row.scope + "-" + reload} row={row} bot={bot} data={data} save={save} advanced={advanced} />)}
    {!data.project && <p className="px-3.5 text-[12px] text-ink-tertiary">在此会话确认工作区后，可管理项目记忆。</p>}
  </>;
}
