import { lazy, Suspense, useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { appendComposerDraft, cancelDraftSendRequest, prependComposerDraft } from "@/lib/drafts";
import { relayLink } from "@/lib/relay-server";
import { applySkinChoice, THEME_SKINS } from "@/lib/skins";
import { addTemplate } from "@/lib/template-add";
import { templateDetailsOf } from "@/lib/template-details";
import { wearTheme } from "@/lib/theme/runtime";
import { api } from "@/state/api";
import { isNewChatThread } from "@/state/new-chat";
import type { Bot } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import type { PluginHost, PluginResult } from "../../../shared/plugins/types";
import { parseThemeFile, THEME_EXPORT_VERSION } from "../../../shared/theme-tokens";
import { MAUS_COLOR_NAMES } from "../../../shared/wire";
import { TemplateDetailsBody } from "../TemplateCard";
import { ExtensionPairing } from "./ExtensionPairing";
import { compact, Details, ExtensionNotice, Fact, primary, Prompt } from "./ExtensionRows";

const EventEditor = lazy(() => import("../RoutineCalendarPage").then(module => ({ default: module.EventEditor })));
const AppEventEditor = lazy(() => import("../automations/AppEventEditor").then(module => ({ default: module.AppEventEditor })));

type Props = {
  result: PluginResult;
  bot: Bot;
  host: PluginHost;
  onDismiss: () => void;
  onLeave: () => void;
  onCommand?: (command: number) => void;
};

function teamPreview(result: PluginResult) {
  if (result.kind !== "team" || !result.team?.length) return;
  const members = result.team.map(({ name, instructions }, index) => ({
    key: `member-${index + 1}`, name, soul: instructions,
    appearance: { color: MAUS_COLOR_NAMES[index % MAUS_COLOR_NAMES.length] },
  }));
  const manifest = { format: "openmaus.team", version: 2, team: { name: result.label, description: result.text, members } };
  const details = templateDetailsOf(manifest);
  // 旧团队格式的预览省略了常驻指令。导入前在原生详情里逐人列出。
  details.bots = details.bots.map((member, index) => ({ ...member, instructions: members[index].soul }));
  return { manifest, details };
}

function nextOccurrence(time: string) {
  const [hours, minutes] = time.split(":").map(Number);
  const date = new Date();
  date.setHours(hours, minutes, 0, 0);
  if (date.getTime() <= Date.now()) date.setDate(date.getDate() + 1);
  return date.getTime();
}

const actions = {
  draft: "追加到草稿", card: "追加到草稿", work: "放到草稿开头",
  team: "确认添加团队", theme: "应用主题", routine: "打开日程编辑器",
};

/** 只展示已经确认的回执。所有写入都由用户在对应的原生入口发起。 */
export function PluginActions({ result, bot, host, onDismiss, onLeave, onCommand }: Props) {
  const store = useStoreRef();
  const [origin] = useState(() => ({ link: relayLink(), bot: bot.id, thread: bot.threadId }));
  const mounted = useRef(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const savedTheme = useRef<string | null>(null);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const current = useCallback(() => {
    if (!mounted.current || relayLink() !== origin.link || origin.bot !== bot.id || origin.thread !== bot.threadId) return false;
    const state = store.state();
    return !isNewChatThread(bot.threadId) && state.newChat?.botId !== bot.id &&
      state.bots.some(item => item.id === bot.id && item.threadId === bot.threadId && !item.hidden && !item.movedTo);
  }, [bot.id, bot.threadId, origin, store]);
  const check = () => {
    if (current()) return true;
    if (mounted.current) setError("设备或会话已切换，请返回扩展重新确认。");
    return false;
  };
  const { kind, label, theme, trigger, command } = result;
  const team = teamPreview(result);
  const work = kind === "work" || (kind === "routine" && result.target === "work");
  const prompt = work ? `/work ${result.text}` : result.text;
  const pair = host === "browser" && (kind === "work" || kind === "routine" || kind === "team");
  const skin = kind === "theme" && theme ? (theme.mode === "system" ? "system" : THEME_SKINS[theme.mode]) : undefined;
  const appearance = skin && theme && parseThemeFile({ name: label, skin, ...(theme.accent && { accent: theme.accent }) });
  const invalid = (kind === "team" && !team) || (kind === "theme" && !appearance) ||
    (kind === "routine" && (!trigger || (trigger.type === "daily" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(trigger.time))));

  async function apply() {
    if (busy || invalid || pair || !check()) return;
    setError("");
    if (kind === "routine") {
      setEditing(true);
      return;
    }
    if (kind === "draft" || kind === "card" || kind === "work") {
      const draft = `bot:${bot.id}:${bot.threadId}`;
      cancelDraftSendRequest(draft);
      if (work) prependComposerDraft(draft, prompt);
      else appendComposerDraft(draft, prompt);
      store.dispatch({ type: "select", id: bot.id });
      onLeave();
      return;
    }
    setBusy(true);
    try {
      if (team) {
        await addTemplate(team.manifest, action => { if (current()) store.dispatch(action); });
        if (check()) onLeave();
      } else if (appearance && skin) {
        // 只允许基础色和强调色，扩展不能注入样式、资源地址或覆盖用户已有的主题。
        if (host !== "browser") {
          if (!savedTheme.current) {
            const imported = await api<{ id: string }>("/api/themes/import", {
              method: "POST", body: JSON.stringify({ mausbotTheme: THEME_EXPORT_VERSION, theme: appearance }),
            });
            if (!check()) return;
            savedTheme.current = imported.id;
          }
          await api("/api/themes/active", {
            method: "PUT", body: JSON.stringify({ id: savedTheme.current, skin }),
          });
          if (!check()) return;
        }
        applySkinChoice(skin);
        wearTheme({ id: savedTheme.current ?? "browser-extension", theme: appearance });
        onDismiss();
      }
    } catch {
      if (check()) setError(team ? "团队导入失败，请检查服务权限和可用名额。" :
        savedTheme.current ? "主题已保存，请重试应用，或在外观设置里选择它。" : "主题保存失败，请检查服务连接和权限。");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const closeEditor = () => setEditing(false);
  return (
    <Details title={label} onBack={onDismiss} busy={busy}>
      <dl>
        <Fact name="当前助手">{bot.name}</Fact>
        {trigger && <Fact name="触发条件">{trigger.type === "daily" ? `每天 ${trigger.time}` : trigger.event}</Fact>}
        {theme && <Fact name="主题模式">{{ light: "浅色", dark: "深色", system: "跟随系统" }[theme.mode]}</Fact>}
        {appearance?.accent && <Fact name="强调色"><span aria-hidden="true" className="me-1.5 inline-block size-3 rounded-full" style={{ backgroundColor: appearance.accent }} />{appearance.accent}</Fact>}
      </dl>
      {team ? <TemplateDetailsBody details={team.details} /> : <Prompt>{prompt}</Prompt>}
      {pair ? <ExtensionPairing onLeave={onLeave} /> : (
        <>
          {(kind === "draft" || kind === "card" || kind === "work") &&
            <p className="text-ink-secondary">已有草稿和附件会保留。请在输入框核对后手动发送。</p>}
          {kind === "routine" && <p className="text-ink-secondary">请在编辑器中核对触发条件和任务内容，保存后生效。</p>}
          {kind === "theme" && host === "browser" && <p className="text-ink-secondary">主题仅应用于当前浏览器。</p>}
          <ExtensionNotice error={invalid ? "扩展回执不完整，请返回重新预览。" : error} busy={busy} />
          <div className="flex flex-wrap items-center gap-2">
            {kind === "card" && command !== undefined && onCommand &&
              <button type="button" className={compact} onClick={() => { if (check()) onCommand(command); }}>预览关联指令</button>}
            <button type="button" data-plugin-action={kind} className={primary} disabled={busy || invalid || editing} onClick={() => void apply()}>
              {trigger?.type === "event" ? "打开应用事件编辑器" : actions[kind]}
            </button>
          </div>
        </>
      )}
      {editing && trigger && createPortal(
        <Suspense fallback={<div className="fixed inset-x-0 top-8 z-[60] mx-auto w-fit rounded-xl bg-panel px-4"><ExtensionNotice busy /></div>}>
          {trigger.type === "daily" ? (
            <EventEditor seed={{ kind: "routine", daily: true, at: nextOccurrence(trigger.time), durationMinutes: 30,
              botIds: [bot.id], name: label, description: prompt, resultsThreadId: bot.threadId, canSave: current }}
              bots={[bot]} lockedBotId={bot.id} routinesOnly onClose={closeEditor} onSavedCall={closeEditor} onSavedRoutine={onDismiss} />
          ) : (
            <AppEventEditor bots={[bot]} initialBotId={bot.id} seed={{ name: label, prompt, event: trigger.event, canSave: current }}
              onClose={closeEditor} onSaved={onDismiss} />
          )}
        </Suspense>, document.body)}
    </Details>
  );
}
