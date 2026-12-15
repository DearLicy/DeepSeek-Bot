import { useEffect, useRef, useState, type FormEvent } from "react";
import { LoaderCircle } from "lucide-react";
import { cleanKey, desktopStore, looksLikeKey } from "@/components/keys/key-save";
import { keyEntry, looksLikeOtherKey } from "@/components/keys/key-catalog";
import { claudeSignInWay } from "@/lib/claude-sign-in";
import { useConnectAiPlace, useConnectAiSteps } from "@/lib/connect-ai-events";
import { myDefaultBot, useViewerEmail } from "@/lib/default-bot";
import { t } from "@/lib/i18n";
import { DEEPSEEK_OFFICIAL } from "@/lib/onboarding";
import { relayLink } from "@/lib/relay-server";
import { api, type ConfigStatus, type InstanceInfo } from "@/state/store";
import { useStoreSource } from "@/state/store-select";
import { DEFAULT_DEEPSEEK_MODEL } from "../../../shared/deepseek/models";
import { NetworkHint, pageLocal } from "@/pages-local/model/network-hint";
import { PILL } from "./SignInPill";
import { aiRuns } from "./welcome-ai";

type Verdict = { ok: boolean; reason?: string; models?: unknown };
type Selection = { instanceId: string; model: string };
type Saved = { selection: Selection; needsDefault: boolean; host: ReturnType<typeof relayLink> };
export type ConnectionStatus = "idle" | "checking" | "failed";

function officialSelection(verdict: Verdict, key: string): Selection | null {
  if (verdict.ok !== true || !Array.isArray(verdict.models)) return null;
  const models = verdict.models.filter((id): id is string => typeof id === "string" && !id.includes(key) && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id));
  const model = models.includes(DEFAULT_DEEPSEEK_MODEL) ? DEFAULT_DEEPSEEK_MODEL : models[0];
  return model ? { instanceId: DEEPSEEK_OFFICIAL, model } : null;
}

/** 密钥只从输入框进入本次校验和保存，不写入组件状态、事件或错误文本。 */
export function DeepSeekConnection({ onReady, onStatus }: {
  onReady: (instanceId: string) => void;
  onStatus: (status: ConnectionStatus) => void;
}) {
  const store = useStoreSource();
  const viewer = useViewerEmail();
  const step = useConnectAiSteps(useConnectAiPlace());
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [saved, setSaved] = useState<Saved | null>(null);
  useEffect(() => () => { request.current?.abort(); }, []);

  const connect = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (request.current) return;
    const key = cleanKey(input.current?.value ?? "");
    if (!saved && (!looksLikeKey(key) || key.length > 512 || looksLikeOtherKey(keyEntry("deepseek"), key))) {
      setFailure(t("keys.notAKey"));
      input.current?.focus();
      return;
    }
    const host = saved ? saved.host : relayLink();
    const saveOnDesktop = host ? undefined : desktopStore("deepseekApiKey");
    const controller = new AbortController();
    const { signal } = controller;
    const currentHost = () => {
      if (relayLink() === host) return true;
      setFailure("已切换连接，请在当前设备重新设置。");
      if (input.current) input.current.value = "";
      setSaved(null);
      return false;
    };
    if (!currentHost()) return;
    request.current = controller;
    setBusy(true);
    onStatus("checking");
    setFailure(null);
    step("chosen", { driverKind: DEEPSEEK_OFFICIAL });
    let problem = t("keys.testUnreachable");
    let completed = false;
    try {
      let selection = saved?.selection;
      if (!selection) {
        const verdict = await api<Verdict>("/api/keys/test", {
          method: "POST", body: JSON.stringify({ provider: "deepseek", key }), timeoutMs: 15_000, signal, redirect: "error", cache: "no-store",
        });
        if (signal.aborted || !currentHost()) return;
        selection = officialSelection(verdict, key) ?? undefined;
        if (!selection) {
          setFailure(verdict.reason === "rejected" ? t("keys.testRejected") : verdict.ok ? "没有找到可用的 DeepSeek 模型。" : problem);
          return;
        }
        problem = t("keys.row.notKept");
        // 本机 Electron 使用原加密凭据槽。连接个人服务器时，密钥仅交给当前宿主保存。
        const config = saveOnDesktop
          ? await saveOnDesktop(key)
          : await api<ConfigStatus>("/api/config", { method: "PATCH", body: JSON.stringify({ deepseek: { key }, defaultModelSelection: selection }), timeoutMs: 30_000, signal, redirect: "error", cache: "no-store" });
        if (signal.aborted || !currentHost()) return;
        if (!config.deepseek?.configured) {
          setFailure(problem);
          return;
        }
        if (input.current) input.current.value = "";
        store.dispatch({ type: "configStatus", config });
        setSaved({ selection, needsDefault: Boolean(saveOnDesktop), host });
      }
      problem = "密钥已保存，暂时无法连接模型，请重试。";
      if (saved?.needsDefault ?? Boolean(saveOnDesktop)) {
        const config = await api<ConfigStatus>("/api/config", { method: "PATCH", body: JSON.stringify({ defaultModelSelection: selection }), timeoutMs: 15_000, signal, redirect: "error", cache: "no-store" });
        if (signal.aborted || !currentHost()) return;
        store.dispatch({ type: "configStatus", config });
        setSaved({ selection, needsDefault: false, host });
      }
      const result = await api<{ instances: InstanceInfo[]; claudeSignIn?: unknown }>("/api/instances?fresh=1", { timeoutMs: 30_000, signal, redirect: "error", cache: "no-store" });
      if (signal.aborted || !currentHost()) return;
      const instance = result.instances.find((item) => item.instanceId === DEEPSEEK_OFFICIAL && item.driverKind === DEEPSEEK_OFFICIAL);
      store.dispatch({ type: "instances", instances: result.instances, claudeSignIn: claudeSignInWay(result.claudeSignIn) });
      if (!instance || !aiRuns(instance)) {
        setFailure(problem);
        return;
      }
      const bot = myDefaultBot(store.getState().bots, viewer);
      if (bot && !bot.busy && (bot.modelSelection.instanceId !== selection.instanceId || bot.modelSelection.model !== selection.model)) {
        store.dispatch({ type: "setModel", botId: bot.id, selection });
      }
      onReady(instance.instanceId);
      completed = true;
    } catch {
      if (!signal.aborted && currentHost()) setFailure(problem);
    } finally {
      if (!signal.aborted) {
        request.current = null;
        onStatus(completed ? "idle" : "failed");
        setBusy(false);
      }
    }
  };

  return (
    <form onSubmit={connect} autoComplete="off" data-deepseek-connect="" className="flex w-[288px] max-w-full flex-col items-center gap-2">
      {!saved && <input ref={input} type="password" autoComplete="off" autoCapitalize="off" spellCheck={false} disabled={busy}
        data-deepseek-key="" aria-label={t("keys.deepseek.label")} placeholder={t("keys.deepseek.label")}
        onInput={() => setFailure(null)}
        className="h-9 w-full rounded-[18px] border-[0.5px] border-ink/10 bg-composer px-4 text-[14px] text-ink placeholder:text-ink-tertiary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50" />}
      <button type="submit" data-primary="" className={PILL} disabled={busy}>
        {busy && <LoaderCircle size={14} aria-hidden="true" className="shrink-0 animate-spin" />}
        {busy ? t("common.checking") : saved ? t("common.checkAgain") : t("onboarding.meet.connectNamed", { name: "DeepSeek" })}
      </button>
      {failure && <p role="alert" className="text-center text-[13px] leading-[18px] text-danger">
        {pageLocal() && failure === t("keys.testUnreachable") ? <NetworkHint /> : failure}
      </p>}
    </form>
  );
}
