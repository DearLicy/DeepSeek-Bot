import { useEffect, useRef, useState } from "react";
import { BriefcaseBusiness, MessageCircle, WandSparkles } from "lucide-react";
import { cn } from "@/lib/cn";
import { getDraft, getDraftAttachments, getDraftChannelMode, markDraftEdited, restoreComposerDraft } from "@/lib/drafts";
import { mentionPicksFor, restoreMentionPicks } from "@/lib/mention-picks";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { isNewChatThread } from "@/state/new-chat";
import { useStoreRef } from "@/state/store-ref";
import { getWorkThread, workEngineNames, type WorkThread } from "@/state/work";
import type { Bot, InstanceInfo } from "@/state/store";
import { WorkSelectorDialog } from "./WorkSelectorDialog";

export type WorkCommand = "work" | "dsh";
const labels = { chat: "聊天", auto: "自动", work: "工作" };
const icons = { chat: MessageCircle, auto: WandSparkles, work: BriefcaseBusiness };

function workCommand(text: string): WorkCommand | undefined {
  const id = /^\s*\/(work|dsh)(?:\s|$)/i.exec(text)?.[1].toLowerCase();
  return id === "work" || id === "dsh" ? id : undefined;
}

type Intent = { draftId: string; command?: WorkCommand };
// 新聊天落到真实线程时，聊天页会重新挂载输入框。只把打开请求交给这一个输入框。
let landing: Intent | undefined;
const landed = new Set<() => void>();
function moveDraft(source: string, destination: string) {
  let storage: Storage | undefined;
  try { storage = localStorage; } catch { /* 无痕窗口可使用原有内存草稿。 */ }
  if (getDraft(storage, destination) || getDraftAttachments(storage, destination).length) return;
  const text = getDraft(storage, source);
  const attachments = getDraftAttachments(storage, source);
  if (!text && !attachments.length) return;
  const picks = mentionPicksFor(source);
  restoreMentionPicks(destination, picks.ids(text));
  restoreComposerDraft(destination, { text, attachments, channelMode: getDraftChannelMode(storage, source) });
  picks.clear();
  markDraftEdited(source);
  restoreComposerDraft(source, { text: "", attachments: [] });
}

type SelectorOptions = {
  bot?: Bot;
  instance?: InstanceInfo;
  draftId: string;
  phone: boolean;
  disabled: boolean;
  focus: () => void;
  clearBareCommand: () => void;
};

export function useWorkSelector({ bot, instance, draftId, phone, disabled, focus, clearBareCommand }: SelectorOptions) {
  const store = useStoreRef();
  const owner = useOwnerOrAdmin();
  const botId = bot?.id;
  const threadId = bot?.threadId;
  const compatible = Boolean(botId && threadId && instance?.instanceId === bot?.modelSelection.instanceId
    && (instance?.driverKind === "openai-compat" || (instance?.driverKind === "deepseekOfficial" && instance.instanceId === "deepseekOfficial")));
  const available = owner === true && compatible;
  const [intent, setIntent] = useState<Intent>();
  const [saved, setSaved] = useState<{ draftId: string; thread: WorkThread }>();
  const [making, setMaking] = useState(false);
  const makingRef = useRef(false);
  const open = available && intent?.draftId === draftId;
  const thread = saved?.draftId === draftId ? saved.thread : undefined;

  useEffect(() => {
    if (!available) return;
    const show = () => {
      if (landing?.draftId !== draftId) return;
      setIntent(landing);
      landing = undefined;
    };
    show();
    landed.add(show);
    return () => { landed.delete(show); };
  }, [available, draftId]);

  useEffect(() => {
    if (!available || open || !botId || !threadId || isNewChatThread(threadId)) return;
    let read: AbortController | undefined;
    const refresh = () => {
      read?.abort();
      const next = read = new AbortController();
      void getWorkThread(botId, threadId, next.signal, true).then((answer) => {
        if (!next.signal.aborted) setSaved({ draftId, thread: answer });
      }).catch(() => { /* 打开弹窗时再读取，并提供重试。 */ });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => { read?.abort(); window.removeEventListener("focus", refresh); };
  }, [available, draftId, botId, threadId, open]);

  function show(command?: WorkCommand) {
    if (!available || disabled || !botId || !threadId || makingRef.current) return;
    if (!isNewChatThread(threadId)) return setIntent({ draftId, command });
    makingRef.current = true;
    setMaking(true);
    const done = () => { makingRef.current = false; setMaking(false); };
    store.dispatch({
      type: "makeNewChat", botId, threadId, onError: done,
      onMade: (id) => {
        done();
        const state = store.state();
        if (state.newChat || state.selectedId !== botId || state.bots.find((item) => item.id === botId)?.threadId !== id) return;
        const next = `bot:${botId}:${id}`;
        moveDraft(draftId, next);
        landing = { draftId: next, command };
        for (const notify of landed) notify();
      },
    });
  }

  function intercept(text: string) {
    if (!compatible) return false;
    const command = workCommand(text);
    if (!available && command) {
      store.dispatch({ type: "error", message: owner === false ? "当前设备没有工作权限。" : "正在确认工作权限，请稍后再试。" });
      return true;
    }
    const working = thread && thread.mode !== "chat";
    if (!command && !working) return makingRef.current || open;
    if (working && thread && thread.confirmed && thread.workspace.trim() && (command !== "dsh" || thread.engine === "dsh")
      && !/^\s*\/(work|dsh)\s*$/i.test(text)) return open;
    show(command);
    return true;
  }

  const mode = thread?.mode ?? "chat";
  const Icon = icons[mode];
  const name = mode === "chat" || !thread ? labels[mode] : `${labels[mode]}，${workEngineNames[thread.engine]}`;
  const title = making ? "正在创建会话" : `切换会话模式，当前为${name}`;
  const button = available && (
    <button type="button" data-work-selector={mode} aria-label={title} title={title} disabled={disabled || making}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => show()}
      className={cn("inline-flex shrink-0 items-center justify-center gap-1 rounded-full font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50",
        phone ? "mb-2 h-8 px-2.5 text-[13px]" : "size-7 text-[12px] @min-[660px]/composer:w-auto @min-[660px]/composer:px-2",
        mode === "chat" ? "bg-ink/[0.06] text-ink-secondary hover:bg-ink/[0.09] hover:text-ink" : "bg-accent/10 text-accent-text hover:bg-accent/15")}>
      <Icon size={15} aria-hidden="true" /><span className={phone ? undefined : "hidden @min-[660px]/composer:inline"}>{labels[mode]}</span>
    </button>
  );
  const close = () => { setIntent(undefined); focus(); };
  const dialog = open && bot && (
    <WorkSelectorDialog key={draftId} bot={bot} command={intent?.command} onClose={close}
      onSaved={(value) => {
        setSaved({ draftId, thread: value });
        if (intent?.command && value.mode !== "chat") clearBareCommand();
        close();
      }} />
  );
  return { available, button, dialog, intercept };
}
