import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { SettingsGroup, SettingsLook, SettingsMark, SettingsRows, StatusDot } from "./SettingsPrimitives";
import { relayLink } from "@/lib/relay-server";
import { cancelWorkEngineInstall, getWorkEngines, installWorkEngine, workEngineNames, type WorkEngineId, type WorkEngineStatus } from "@/state/work";
import { useUpdatedOnce } from "@/hooks/use-updated-once";
import { ArrowUpRight, Check, ChevronDown, RefreshCw } from "lucide-react";
import { type InstanceInfo } from "@/state/store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { sponsorRowRaised } from "@/lib/modelgo-offer";
import { InstanceProviderMark } from "./ProviderIcons";
import { useStoreActions } from "@/state/store-select";
import { cliUpdateStatus, useCliUpdate } from "./CliUpdates";
import { keyOnlyEngine } from "../../shared/engine-sign-in";

export function engineReady(instance: InstanceInfo): boolean {
  // Only found installed while its checks could not finish: its sign-in is not known yet.
  if (instance.snapshot.unverified === true) return false;
  if (instance.driverKind === "clineAgent") {
    return instance.snapshot.state === "available" && instance.snapshot.authenticated === true;
  }
  return instance.snapshot.state === "available" &&
    ((instance.access === "custom" && !keyOnlyEngine(instance)) || instance.snapshot.authenticated !== false);
}

const providers: Record<string, string> = {
  claudeAgent: "Anthropic", codex: "OpenAI", grok: "xAI", grokBuild: "xAI", grokAgent: "xAI",
  kimiAgent: "Moonshot AI", droidAgent: "Factory",
  antigravityAgent: "Google", opencodeGo: "OpenCode", qwenAgent: "Qwen",
  hermesAgent: "Nous Research", clineAgent: "Cline", copilotAgent: "GitHub", commandCodeAgent: "Command Code", minimaxCodeAgent: "MiniMax", qoderAgent: "Qoder", kiroAgent: "Amazon Web Services", devinAgent: "Cognition", piAgent: "pi.dev", mistral: "Mistral AI", mistralVibeAgent: "Mistral AI", minimax: "MiniMax", cerebras: "Cerebras", groq: "Groq", greenference: "Greenference", modelgo: "ModelGo", meta: "Meta", museCode: "Meta", deepseekAgent: "DeepSeek", deepseekOfficial: "DeepSeek",
};

export function providerName(instance: InstanceInfo): string {
  return providers[instance.driverKind] ?? instance.driverKind;
}

/** What a card that stands for several accounts says about all of them. */
export interface EngineCardSummary { title: string; subtitle: string; ready: boolean; status: string; action: string }

/** Children stay mounted so closing a card does not abandon an in-progress sign-in or a CLI path draft. */
export function EngineCard({ instance, children, summary, bare = false }: { instance: InstanceInfo; children: ReactNode; summary?: EngineCardSummary; bare?: boolean }) {
  if (bare) return <div data-engine-card={instance.instanceId} className="min-w-0">{children}</div>;
  const ready = summary?.ready ?? engineReady(instance);
  const email = instance.snapshot.authenticated === true ? instance.snapshot.account?.email : undefined;
  const title = summary?.title ?? instance.displayName;
  const subtitle = summary?.subtitle ?? email ?? (instance.access === "custom"
    ? t("engines.library.custom")
    : providerName(instance));
  // Some CLIs return their executable name rather than a version.
  const version = instance.snapshot.version?.match(/\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?/)?.[0];
  const updatedTo = useUpdatedOnce(instance);
  const cli = useCliUpdate(instance);
  const cliStatus = ready && cli ? cliUpdateStatus(cli.row) : null;
  const cliOffered = cli?.row.state === "available";
  return (
    <details data-engine-card={instance.instanceId} className="group/engine min-w-0 rounded-2xl border border-hairline/40 bg-card transition-colors open:col-span-full open:border-hairline/70 hover:border-hairline/70">
      <summary className="cursor-pointer list-none rounded-2xl p-4 outline-none focus-visible:ring-2 focus-visible:ring-accent [&::-webkit-details-marker]:hidden">
        <div className="flex min-w-0 items-center gap-3">
          <span aria-hidden="true" className="flex size-12 shrink-0 items-center justify-center rounded-xl border border-hairline/30 bg-panel">
            <InstanceProviderMark instance={instance} size={28} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] font-semibold tracking-[-0.015em] text-ink" title={title}>{title}</div>
            <div className="mt-1 truncate text-[12px] text-ink-secondary" title={subtitle}>{subtitle}</div>
          </div>
          <ChevronDown size={16} aria-hidden="true" className="shrink-0 text-ink-secondary transition-transform group-open/engine:rotate-180 motion-reduce:transition-none" />
        </div>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-[11px] font-medium", ready ? "bg-success/10 text-success" : "bg-control text-ink-secondary")}>
            {ready ? <Check size={12} aria-hidden="true" /> : <span className="size-1.5 rounded-full bg-warning" aria-hidden="true" />}
            {summary?.status ?? (ready ? t("onboarding.engines.ready") : instance.snapshot.state === "available" && instance.snapshot.authenticated === false
              ? t("model.signInRequired") : t("onboarding.engines.needsSetup"))}
          </span>
          {cliStatus ? (
            <span data-cli-update-status="" className={cn("text-[11px] font-medium tabular-nums", cliOffered ? "text-accent-text" : "text-ink-secondary")}>{cliStatus}</span>
          ) : summary ? (
            <span className={cn("text-[11px] font-medium", ready ? "text-ink-secondary" : "text-accent-text")}>{summary.action}</span>
          ) : ready ? (
            <span className="text-[11px] tabular-nums text-ink-secondary">{updatedTo ? t("engines.updatedTo", { version: updatedTo }) : version ? `v${version}` : t("engines.library.manage")}</span>
          ) : (
            <span className="inline-flex items-center gap-1 text-[12px] font-semibold text-accent-text">
              {t("engines.library.setup")}<ArrowUpRight size={13} aria-hidden="true" />
            </span>
          )}
        </div>
      </summary>
      <div className="min-w-0 border-t border-hairline/40 p-4">{children}</div>
    </details>
  );
}

export function EngineSections({ instances, renderEngine, isReady = engineReady, offerModelgo = false }: {
  instances: InstanceInfo[];
  renderEngine: (instance: InstanceInfo) => ReactNode;
  isReady?: (instance: InstanceInfo) => boolean;
  /** The sponsor's provider stands among the first three of its section, where it may be offered (modelgoOfferable). */
  offerModelgo?: boolean;
}) {
  // Flat, instance-keyed siblings: separate section parents would remount a card that moves between groups and drop
  // unsaved input.
  return <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,280px),1fr))] items-start gap-3">
    {[true, false].flatMap((ready) => {
      const listed = instances.filter((instance) => isReady(instance) === ready);
      const rows = offerModelgo ? sponsorRowRaised(listed, listed.find((instance) => instance.driverKind === "modelgo"), (instance) => instance.driverKind === "grokBuild") : listed;
      if (!rows.length) return [];
      const label = t(ready ? "onboarding.engines.ready" : "onboarding.engines.needsSetup");
      return [
        <div key={`heading-${ready}`} className={cn("col-span-full flex items-center justify-between gap-3 px-4", !ready && instances.some(isReady) && "mt-4")}>
          <h2 className="text-[12px] font-semibold text-ink-secondary">{label}</h2>
          <span className="text-[11px] tabular-nums text-ink-secondary">{t(rows.length === 1 ? "engines.library.countOne" : "engines.library.count", { count: rows.length })}</span>
        </div>,
        ...rows.map((instance) => <div key={instance.instanceId} className="contents">{renderEngine(instance)}</div>),
      ];
    })}
    {instances.length === 0 && <p className="col-span-full py-4 text-[13px] text-ink-secondary">{t("engines.none")}</p>}
  </div>;
}

export function RefreshEngines() {
  const { refreshInstances } = useStoreActions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const settings = useContext(SettingsLook);
  const check = async () => {
    setBusy(true);
    setError(null);
    setChecked(false);
    try { await refreshInstances({ reportErrors: true }); setChecked(true); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  // In Settings it is a section header's quiet button, a direct child of the header's action slot, so its text ends on
  // the card's control edge like every other quiet button; a failure is the button's tooltip and its status.
  if (settings) {
    return <button type="button" disabled={busy} onClick={() => void check()} className="settings-quiet cursor-pointer disabled:opacity-40"
      title={error ? t("engineSetup.checkFailed", { reason: error }) : undefined} aria-live="polite">
      {busy ? t("common.checking") : error ? t("common.tryAgain") : t("engines.library.refresh")}
    </button>;
  }
  return <div>
    <button type="button" disabled={busy} onClick={() => void check()} className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-2 text-[12px] font-medium text-ink-secondary hover:bg-control hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50">
      <RefreshCw size={13} aria-hidden="true" className={cn(busy && "animate-spin")} />
      {busy ? t("common.checking") : t("engines.library.refresh")}
    </button>
    {error && <p role="alert" className="mt-1 text-[12px] text-danger">{t("engineSetup.checkFailed", { reason: error })}</p>}
    {checked && <p role="status" className="mt-1 text-[11px] text-ink-secondary">{t("engineSetup.checked")}</p>}
  </div>;
}

const workDriver = { dsh: "deepseekAgent", codex: "codex", claude: "claudeAgent" } as const;
const workOrder: WorkEngineId[] = ["dsh", "codex", "claude"];

/** 安装属于当前宿主。切换设备、退出设置或取消安装后，旧请求不能覆盖新的结果。 */
export function WorkEngineLibrary() {
  const [engines, setEngines] = useState<WorkEngineStatus[]>([]);
  const [pending, setPending] = useState<Partial<Record<WorkEngineId, "install" | "cancel">>>({});
  const [errors, setErrors] = useState<Partial<Record<WorkEngineId, string>>>({});
  const [unavailable, setUnavailable] = useState(false);
  const [reading, setReading] = useState(false);
  const read = useRef<AbortController | null>(null);
  const operations = useRef(new Map<WorkEngineId, { kind: "install" | "cancel" }>());
  const host = relayLink();

  const refresh = useCallback(async () => {
    if (relayLink() !== host || read.current) return;
    const controller = new AbortController();
    read.current = controller;
    setReading(true);
    try {
      const status = await getWorkEngines(controller.signal);
      if (controller.signal.aborted || relayLink() !== host) return;
      setEngines(status.engines);
      setUnavailable(false);
    } catch {
      if (!controller.signal.aborted && relayLink() === host) setUnavailable(true);
    } finally {
      if (read.current === controller) {
        read.current = null;
        setReading(false);
      }
    }
  }, [host]);
  useEffect(() => {
    setEngines([]);
    setPending({});
    setErrors({});
    setUnavailable(false);
    void refresh();
    const focus = () => { void refresh(); };
    window.addEventListener("focus", focus);
    const active = operations.current;
    return () => {
      window.removeEventListener("focus", focus);
      active.clear();
      read.current?.abort();
      read.current = null;
    };
  }, [refresh]);

  // 重新打开设置时，安装可能已由另一个窗口发起。只轮询宿主仍在准备的引擎。
  const polling = engines.some(({ installing }) => installing);
  useEffect(() => {
    if (!polling || unavailable) return;
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 2500);
    return () => window.clearInterval(timer);
  }, [polling, unavailable, refresh]);

  const act = async (id: WorkEngineId, kind: "install" | "cancel") => {
    const current = operations.current.get(id);
    if (relayLink() !== host || (current && (kind === "install" || current.kind === "cancel"))) return;
    const operation = { kind };
    operations.current.set(id, operation);
    setPending((prev) => ({ ...prev, [id]: kind }));
    setErrors((prev) => ({ ...prev, [id]: undefined }));
    const valid = () => operations.current.get(id) === operation && relayLink() === host;
    try {
      const { engines: result } = await (kind === "install" ? installWorkEngine(id) : cancelWorkEngineInstall(id));
      if (!valid()) return;
      const updated = result.find((engine) => engine.id === id);
      if (!updated || (kind === "install" && !updated.installed && !updated.installing)) throw new Error();
      read.current?.abort();
      read.current = null;
      setReading(false);
      setUnavailable(false);
      // 并发安装的回执可能乱序，每次只写回本行。
      setEngines((prev) => prev.map((engine) => engine.id === id ? updated : engine));
    } catch {
      if (!valid()) return;
      setErrors((prev) => ({ ...prev, [id]: kind === "cancel" ? "取消未成功，请刷新状态。" : "安装失败，请检查网络和磁盘空间后重试。" }));
      void refresh();
    } finally {
      if (valid()) {
        operations.current.delete(id);
        setPending((prev) => ({ ...prev, [id]: undefined }));
      }
    }
  };

  return (
    <SettingsGroup label="工作引擎" block="work-engines" description="安装后，在对话中选择工作引擎。它会使用当前模型，无需另行登录或填写密钥。"
      actions={<button type="button" className="settings-quiet cursor-pointer disabled:opacity-40" aria-label="刷新工作引擎状态"
        disabled={reading} onClick={() => void refresh()}>{reading ? "检查中…" : "刷新"}</button>}>
      <SettingsRows icons>
        {unavailable && <p role="alert" className="px-4 py-3 text-[13px] leading-[18px] text-danger">无法读取工作引擎状态，请检查与工作设备的连接并刷新。</p>}
        {workOrder.map((id) => {
          const engine = engines.find((item) => item.id === id);
          const name = workEngineNames[id];
          const cancelling = pending[id] === "cancel";
          const installing = Boolean(pending[id] || engine?.installing);
          const ready = Boolean(engine?.installed && !installing);
          const message = cancelling ? "正在取消…" : installing ? "正在安装…" : ready ? "已安装" : engine ? "未安装" : unavailable ? "状态未知" : "正在检查…";
          return (
            <div key={id} data-work-engine={id} className="flex min-h-16 items-center gap-3 px-4 py-3">
              <SettingsMark><InstanceProviderMark instance={{ driverKind: workDriver[id] }} size={18} subtle /></SettingsMark>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-[14px] leading-5 text-ink">{name}</span>
                <span role="status" className="truncate text-[13px] leading-[18px] text-ink-secondary">
                  <StatusDot tone={ready ? "success" : null} />{message}{engine?.version && " · " + engine.version}
                </span>
                {!ready && errors[id] && <span role="alert" className="text-[12px] leading-4 text-danger">{errors[id]}</span>}
              </span>
              {ready ? <Check aria-hidden="true" size={16} className="shrink-0 text-success" /> : (
                <button type="button" className="ui-button shrink-0" aria-label={(installing ? "取消安装 " : "安装 ") + name}
                  disabled={!engine || cancelling || (unavailable && !installing)}
                  onClick={() => void act(id, installing ? "cancel" : "install")}>
                  {installing ? "取消" : "安装"}
                </button>
              )}
            </div>
          );
        })}
      </SettingsRows>
    </SettingsGroup>
  );
}
