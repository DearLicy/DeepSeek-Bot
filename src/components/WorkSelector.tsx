import { useEffect, useRef, useState } from "react";
import { BriefcaseBusiness, MessageCircle, WandSparkles } from "lucide-react";
import { picturesForSend } from "@/lib/browser-picks";
import { cn } from "@/lib/cn";
import { newThreadPrompt } from "@/lib/composer-commands";
import { getDraft, getDraftAttachments, getDraftChannelMode, markDraftEdited, restoreComposerDraft } from "@/lib/drafts";
import { mentionPicksFor, restoreMentionPicks } from "@/lib/mention-picks";
import { usePageVisible } from "@/lib/page-visible";
import { relayLink } from "@/lib/relay-server";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { isNewChatThread, newChatThreadId } from "@/state/new-chat";
import { useStoreRef } from "@/state/store-ref";
import { getWorkThread, workEngineNames, type WorkThread } from "@/state/work";
import type { Bot, InstanceInfo } from "@/state/store";
import { isWorkRequest, workPrefix } from "../../shared/work-intent";
import { delegationBadge } from "./WorkSelectorDelegation";
import { WorkSelectorDialog } from "./WorkSelectorDialog";
import { isLocalPages, isPagesBuild, openPagesPairing, pairedPage } from "../pages-pair/client";

export type WorkCommand = "work" | "dsh";
const labels = { chat: "聊天", auto: "自动", work: "工作" };
const icons = { chat: MessageCircle, auto: WandSparkles, work: BriefcaseBusiness };

function workCommand(text: string): WorkCommand | undefined {
  const id = workPrefix.exec(text)?.[1].toLowerCase();
  return id === "work" || id === "dsh" ? id : undefined;
}

type Context = { draftId: string; host: ReturnType<typeof relayLink> };
type Intent = Context & { command?: WorkCommand };
// 新聊天落到真实线程时，聊天页会重新挂载输入框。只把打开请求交给这一个输入框。
let landing: Intent | undefined;
const landed = new Set<() => void>();
function moveDraft(source: string, destination: string, previousThread?: string) {
  let storage: Storage | undefined;
  try { storage = localStorage; } catch { /* 无痕窗口可使用原有内存草稿。 */ }
  if (getDraft(storage, destination) || getDraftAttachments(storage, destination).length) return;
  const current = getDraft(storage, source);
  const text = previousThread ? newThreadPrompt(current) : current;
  const { sent: attachments, left } = picturesForSend(previousThread ?? "", getDraftAttachments(storage, source), !previousThread);
  if (!text && !attachments.length) return;
  const picks = mentionPicksFor(source);
  restoreMentionPicks(destination, picks.ids(text));
  restoreComposerDraft(destination, { text, attachments, channelMode: getDraftChannelMode(storage, source) });
  picks.clear();
  markDraftEdited(source);
  restoreComposerDraft(source, { text: "", attachments: left });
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
  const host = relayLink();
  const visible = usePageVisible();
  const botId = bot?.id;
  const threadId = bot?.threadId;
  const compatible = Boolean(botId && threadId && instance?.instanceId === bot?.modelSelection.instanceId
    && (instance?.driverKind === "openai-compat" || (instance?.driverKind === "deepseekOfficial" && instance.instanceId === "deepseekOfficial")));
  const paired = pairedPage();
  const local = isLocalPages();
  const available = compatible && (isPagesBuild()
    ? local || (paired?.botId === botId && paired?.threadId === threadId)
    : owner === true);
  const [intent, setIntent] = useState<Intent>();
  const [saved, setSaved] = useState<Context & { thread: WorkThread }>();
  const [making, setMaking] = useState(false);
  const makingRef = useRef(false);
  const open = available && intent?.draftId === draftId && intent.host === host;
  const thread = saved?.draftId === draftId && saved.host === host ? saved.thread : undefined;

  useEffect(() => {
    if (!available) return;
    const show = () => {
      if (landing?.draftId !== draftId || landing.host !== host) return;
      setIntent(landing);
      landing = undefined;
    };
    show();
    landed.add(show);
    return () => { landed.delete(show); };
  }, [available, draftId, host]);

  const busy = Boolean(bot?.busy && thread?.mode === "work" && thread.engine === "dsh");
  useEffect(() => {
    if (local || !visible || !available || open || !botId || !threadId || isNewChatThread(threadId)) return;
    let read: AbortController | undefined;
    let timer: number | undefined;
    const refresh = () => {
      window.clearTimeout(timer);
      read?.abort();
      if (relayLink() !== host) return;
      const next = read = new AbortController();
      void getWorkThread(botId, threadId, next.signal, true).then((answer) => {
        if (next.signal.aborted || relayLink() !== host) return;
        setSaved({ draftId, host, thread: answer });
        if (busy || answer.current?.delegation?.phase === "running") timer = window.setTimeout(refresh, 3000);
        else if (answer.delegation) timer = window.setTimeout(refresh, 15_000);
      }).catch(() => {
        if (!next.signal.aborted && busy) timer = window.setTimeout(refresh, 8000);
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => { window.clearTimeout(timer); read?.abort(); window.removeEventListener("focus", refresh); };
  }, [available, draftId, botId, threadId, open, host, visible, busy, local]);

  function show(command?: WorkCommand, startNew = false) {
    if (!available || disabled || !botId || !threadId || makingRef.current) return;
    if (isPagesBuild()) { openPagesPairing(); return; }
    if (!startNew && !isNewChatThread(threadId)) return setIntent({ draftId, host, command });
    makingRef.current = true;
    setMaking(true);
    const done = () => { makingRef.current = false; setMaking(false); };
    if (startNew) store.dispatch({ type: "newTask", botId });
    store.dispatch({
      type: "makeNewChat", botId, threadId: startNew ? newChatThreadId(botId) : threadId, onError: done,
      onMade: (id) => {
        done();
        const state = store.state();
        if (relayLink() !== host || state.newChat || state.selectedId !== botId || state.bots.find((item) => item.id === botId)?.threadId !== id) return;
        const next = `bot:${botId}:${id}`;
        moveDraft(draftId, next, startNew ? threadId : undefined);
        landing = { draftId: next, command, host };
        for (const notify of landed) notify();
      },
    });
  }

  function intercept(text: string, startNew = false) {
    if (!compatible) return false;
    const command = workCommand(text);
    if (startNew && !command) return false;
    if (relayLink() !== host) {
      store.dispatch({ type: "error", message: "已切换工作设备，请重新确认会话模式。" });
      return true;
    }
    if (!available && command) {
      store.dispatch({ type: "error", message: owner === false ? "当前设备没有工作权限。" : "正在确认工作权限，请稍后再试。" });
      return true;
    }
    const working = thread?.mode === "work" || (thread?.mode === "auto"
      && isWorkRequest(text, [bot?.name, bot?.title].filter(Boolean).join(" ")));
    if (!command && !working) return makingRef.current || open;
    if (!startNew && working && thread && thread.confirmed && thread.workspace.trim() && (command !== "dsh" || thread.engine === "dsh")
      && !/^\s*\/(work|dsh)\s*$/i.test(text)) return open;
    show(command, startNew);
    return true;
  }

  const mode = thread?.mode ?? "chat";
  const Icon = icons[mode];
  const name = mode === "chat" || !thread ? labels[mode] : `${labels[mode]}，${workEngineNames[thread.engine]}`;
  const badge = delegationBadge(thread);
  const title = local ? "配对个人服务后使用工作模式" : paired ? "管理个人服务配对，当前为" + name :
    making ? "正在创建会话" : [`切换会话模式，当前为${name}`, badge?.title].filter(Boolean).join("，");
  const button = available && (
    <button type="button" data-work-selector={mode} data-work-delegation-badge={badge?.phase} aria-label={title} title={title} disabled={disabled || making}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => show()}
      className={cn("inline-flex shrink-0 items-center justify-center gap-1 rounded-full font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50",
        phone ? "mb-2 h-8 px-2.5 text-[13px]" : badge ? "h-7 px-2 text-[12px]" : "size-7 text-[12px] @min-[660px]/composer:w-auto @min-[660px]/composer:px-2",
        mode === "chat" ? "bg-ink/[0.06] text-ink-secondary hover:bg-ink/[0.09] hover:text-ink" : "bg-accent/10 text-accent-text hover:bg-accent/15")}>
      <Icon size={15} aria-hidden="true" /><span className={badge ? "tabular-nums" : phone ? undefined : "hidden @min-[660px]/composer:inline"}>{badge?.text ?? labels[mode]}</span>
    </button>
  );
  const close = () => { setIntent(undefined); focus(); };
  const dialog = open && bot && (
    <WorkSelectorDialog key={draftId} bot={bot} command={intent?.command} onClose={close}
      onSaved={(value) => {
        setSaved({ draftId, host, thread: value });
        if (intent?.command && value.mode !== "chat") clearBareCommand();
        close();
      }} />
  );
  return { available, button, dialog, intercept };
}
