import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BriefcaseBusiness, Check, Download, FolderOpen, LoaderCircle, Monitor } from "lucide-react";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";
import { askComputerPanelView, openComputerPanelOn } from "@/lib/computer-panel-focus";
import { usePageVisible } from "@/lib/page-visible";
import { relayLink } from "@/lib/relay-server";
import type { Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import {
  cancelWorkEngineInstall, getWorkEngines, getWorkThread, installWorkEngine, saveWorkThread, workEngineNames,
  type WorkEngineId, type WorkEngineStatus, type WorkMode, type WorkThread,
} from "@/state/work";
import type { WorkCommand } from "./WorkSelector";
import { DelegationFields, DelegationProgress, delegationDraft, parseDelegation, type DelegationDraft } from "./WorkSelectorDelegation";

const modes = { chat: "聊天", auto: "自动", work: "工作" };
const tips = {
  chat: "直接与当前模型对话。需要处理文件或编写代码时，可输入 /work 或 /dsh。",
  auto: "按任务选择聊天或工作。工程师和明确的开发任务会使用工作引擎。",
  work: "此会话的后续消息会交给工作引擎处理，审批和结果仍在这里显示。",
};
const modeIds: WorkMode[] = ["chat", "auto", "work"];
const engineIds: WorkEngineId[] = ["dsh", "codex", "claude"];
const choiceStyle = "min-w-0 rounded-lg px-1 py-2 text-[13px] font-medium focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";
const buttonStyle = "inline-flex shrink-0 items-center justify-center gap-1 rounded-lg px-3 py-2 text-[13px] font-medium focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-40";

function failure(error: unknown, fallback: string) {
  const status = (error as { status?: number } | undefined)?.status;
  const detail = error instanceof Error ? error.message : "";
  if (status === 403) return "当前设备没有工作权限，请使用已授权的设备。";
  if (status === 404) return "请连接支持工作引擎的服务后再试。";
  if (status === 409) {
    if (detail.includes("工作目录")) return "无法访问工作目录，请选择目标设备上的其他文件夹。";
    if (detail.includes("未完成安装")) return "安装失败，请检查网络和磁盘空间后重试。";
    if (detail.includes("点击安装")) return "请先安装所选引擎。";
    return "当前任务仍在执行，请稍后再试。";
  }
  if (status === 400 || status === 422) return "请确认工作区位于目标设备上，且允许访问。";
  return fallback;
}

type Props = {
  bot: Bot;
  command?: WorkCommand;
  onClose: () => void;
  onSaved: (answer: WorkThread) => void;
};

export function WorkSelectorDialog({ bot, command, onClose, onSaved }: Props) {
  const dispatch = useStoreDispatch();
  const dialog = useRef<HTMLDivElement>(null);
  const origin = useRef(relayLink()).current;
  const pending = useRef(false);
  const engineRequest = useRef(0);
  const workspaceId = useId();
  const [reload, setReload] = useState(0);
  const [thread, setThread] = useState<WorkThread>();
  const [mode, setMode] = useState<WorkMode>("chat");
  const [workspace, setWorkspace] = useState("");
  const visible = usePageVisible();
  const [draft, setDraft] = useState<DelegationDraft>();
  const [engine, setEngine] = useState<WorkEngineId>("dsh");
  const [engines, setEngines] = useState<WorkEngineStatus[]>([]);
  const [installing, setInstalling] = useState<WorkEngineId>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [engineError, setEngineError] = useState("");
  const pickFolder = origin || window.ogb?.remoteClient?.active ? undefined : window.ogb?.pickFolder;
  const targetCurrent = () => {
    if (relayLink() === origin) return true;
    setError("已切换目标设备，请关闭窗口后重新确认。");
    return false;
  };
  const close = () => { if (!pending.current) onClose(); };
  useModalDialog(dialog, close);
  const working = mode !== "chat";
  const selected = engines.find((entry) => entry.id === engine);
  const busy = installing === engine || selected?.installing;
  const progress = thread?.current?.engine === "dsh" ? thread.current.delegation : undefined;
  const running = progress?.phase === "running";
  const canDelegate = mode === "work" && engine === "dsh" && !running;
  const delegation = canDelegate ? parseDelegation(draft) : undefined;
  const ready = thread && !saving && !running && (!canDelegate || !draft || delegation)
    && (!working || (workspace.trim() && selected?.installed && !busy));

  useEffect(() => {
    if (relayLink() !== origin) {
      setError("已切换目标设备，请关闭窗口后重新确认。");
      return;
    }
    const controller = new AbortController();
    setError("");
    void getWorkThread(bot.id, bot.threadId, controller.signal).then((value) => {
      if (controller.signal.aborted || !targetCurrent()) return;
      setThread(value);
      setMode(command ? "work" : value.mode);
      setEngine(command === "dsh" ? "dsh" : value.engine);
      setWorkspace(value.workspace);
      setDraft(value.confirmed && value.mode === "work" && value.engine === "dsh" ? delegationDraft(value.delegation) : undefined);
    }).catch((reason) => {
      if (!controller.signal.aborted) setError(failure(reason, "暂时无法读取会话设置，请检查连接。"));
    });
    return () => controller.abort();
  }, [bot.id, bot.threadId, command, reload, origin]);

  // 刷新只读取当前线程。一次性分工被消费后，不把旧表单自动设置给下一条。
  const pollMs = running || (bot.busy && thread?.engine === "dsh") ? 2500 : thread?.delegation ? 15_000 : 0;
  useEffect(() => {
    if (!visible || !pollMs || !thread || saving) return;
    const controller = new AbortController();
    let timer: number;
    const refresh = async () => {
      if (relayLink() !== origin || controller.signal.aborted) return;
      try {
        const fresh = await getWorkThread(bot.id, bot.threadId, controller.signal, true);
        if (controller.signal.aborted || relayLink() !== origin) return;
        if (fresh.delegation?.count !== thread.delegation?.count ||
            fresh.delegation?.concurrency !== thread.delegation?.concurrency) {
          setDraft(delegationDraft(fresh.delegation));
        }
        setThread(fresh);
      } catch {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 8000);
      }
    };
    timer = window.setTimeout(refresh, pollMs);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [visible, pollMs, thread, saving, origin, bot.id, bot.threadId]);

  // 只在选择工作时读安装状态，窗口关闭后由宿主继续安装。
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!working || installing || relayLink() !== origin) return;
    const controller = new AbortController();
    const revision = ++engineRequest.current;
    let timer: number | undefined;
    const read = async () => {
      if (controller.signal.aborted || engineRequest.current !== revision || relayLink() !== origin) return;
      try {
        const result = await getWorkEngines(controller.signal);
        if (controller.signal.aborted || engineRequest.current !== revision || relayLink() !== origin) return;
        setEngines(result.engines);
        setEngineError("");
        if (result.engines.some((one) => one.installing)) timer = window.setTimeout(read, 2000);
      } catch (reason) {
        if (!controller.signal.aborted && engineRequest.current === revision) {
          setEngineError(failure(reason, "暂时无法读取安装状态。"));
        }
      }
    };
    void read();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [working, installing, refresh, origin]);

  async function changeInstall(cancel: boolean) {
    if (!targetCurrent()) return;
    const revision = ++engineRequest.current;
    setInstalling(engine);
    setError("");
    setEngineError("");
    try {
      const result = await (cancel ? cancelWorkEngineInstall(engine) : installWorkEngine(engine));
      if (engineRequest.current === revision && targetCurrent()) setEngines(result.engines);
    } catch (reason) {
      if (engineRequest.current === revision) setError(failure(reason, cancel ? "取消安装失败，请重试。" : "安装失败，请检查网络后重试。"));
    } finally {
      if (engineRequest.current === revision) setInstalling(undefined);
    }
  }

  async function save() {
    if (pending.current || !ready || !thread || !targetCurrent()) return;
    if (working && thread.confirmed && mode === thread.mode && engine === thread.engine && workspace.trim() === thread.workspace
      && thread.delegation?.count === delegation?.count && thread.delegation?.concurrency === delegation?.concurrency) {
      onSaved(thread);
      return;
    }
    pending.current = true;
    setSaving(true);
    setError("");
    try {
      const result = await saveWorkThread(bot.id, bot.threadId, {
        mode, engine, workspace: working ? workspace.trim() : thread.workspace, confirmed: working, delegation,
      });
      if (result.mode !== mode || (working && (!result.confirmed || result.engine !== engine || !result.workspace.trim()))) {
        setError("未能确认工作区，请重新选择。");
        return;
      }
      if (result.delegation?.count !== delegation?.count || result.delegation?.concurrency !== delegation?.concurrency) {
        setError("未能确认下一条任务的分工设置，请核对后重试。");
        return;
      }
      if (dialog.current && targetCurrent()) onSaved(result);
    } catch (reason) {
      setError(failure(reason, "未能保存会话设置，请重试。"));
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  return createPortal(
    <div data-thread-overlay="" className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div ref={dialog} role="dialog" tabIndex={-1} aria-modal="true" aria-label="会话模式" aria-busy={saving || undefined}
        className="max-h-[90dvh] w-full max-w-[440px] overflow-y-auto overscroll-contain rounded-2xl border border-hairline/50 bg-panel p-5 text-ink shadow-2xl">
        <h2 className="flex items-center gap-2 text-[15px] font-semibold"><BriefcaseBusiness size={16} aria-hidden="true" />会话模式</h2>
        {!thread && !error && <p className="mt-4 text-[13px] text-ink-secondary" role="status">正在读取会话设置…</p>}
        {thread && <>
          {progress && <DelegationProgress progress={progress} />}
          {!running && <><div role="group" aria-label="选择模式" className="mt-4 grid grid-cols-3 gap-1 rounded-xl bg-inset p-1">
            {modeIds.map((id) => <button type="button" key={id} aria-pressed={mode === id} data-work-mode={id}
              disabled={saving || Boolean(command && id !== "work")} onClick={() => { if (id !== mode) setDraft(undefined); setMode(id); setError(""); }}
              className={cn(choiceStyle, mode === id ? "bg-raised text-ink shadow-sm" : "text-ink-secondary hover:text-ink")}>
              {modes[id]}
            </button>)}
          </div>
          <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">{tips[mode]}</p>
          {working && <>
            <h3 className="mt-4 text-[13px] font-medium">工作引擎</h3>
            <div role="group" aria-label="选择工作引擎" className="mt-2 grid grid-cols-3 gap-1.5">
              {engineIds.map((id) => <button type="button" key={id} aria-pressed={engine === id} data-work-engine={id}
                disabled={saving || Boolean(installing) || (command === "dsh" && id !== "dsh")}
                onClick={() => { if (id !== engine) setDraft(undefined); setEngine(id); setError(""); }}
                className={cn(choiceStyle, "border", engine === id ? "border-accent/60 bg-accent/10 text-accent-text" : "border-hairline/50 hover:bg-control")}>
                {workEngineNames[id]}
              </button>)}
            </div>
            <div className="mt-1 flex min-h-10 items-center justify-between gap-2 text-[12px] text-ink-secondary">
              {engineError ? <>
                <span role="alert">{engineError}</span>
                <button type="button" className={cn(buttonStyle, "text-accent-text hover:bg-control")} onClick={() => setRefresh((n) => n + 1)}>重试</button>
              </> : selected ? <>
                <span role="status" className="flex items-center gap-1 break-all">
                  {busy ? <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" /> : selected.installed && <Check size={14} aria-hidden="true" />}
                  {busy ? "正在安装" : selected.installed ? "已安装" : "尚未安装"} · {selected.version}
                </span>
                {(busy || !selected.installed) && <button type="button" data-work-install={engine}
                  disabled={saving} className={cn(buttonStyle, "text-accent-text hover:bg-control")} onClick={() => void changeInstall(Boolean(busy))}>
                  {!busy && <Download size={14} aria-hidden="true" />}{busy ? "取消安装" : "安装"}
                </button>}
              </> : <span role="status">{engines.length ? "此设备不支持该引擎" : "正在查询安装状态…"}</span>}
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 rounded-xl bg-inset px-3 py-2.5 text-[13px]">
              <dt className="text-ink-secondary">当前模型</dt><dd className="break-all">{bot.modelSelection.model}</dd>
              <dt className="text-ink-secondary">目标设备</dt><dd className="break-all">{thread.host}</dd>
            </dl>
            <label className="mt-4 block text-[13px] font-medium" htmlFor={workspaceId}>工作区</label>
            <div className="mt-1.5 flex items-center gap-2">
              <input id={workspaceId} data-work-workspace="" value={workspace} disabled={saving} spellCheck={false} autoComplete="off"
                className="min-w-0 flex-1 rounded-lg border border-hairline/50 bg-inset px-3 py-2 font-mono text-[13px] focus:border-focus focus:outline-none"
                onChange={(event) => { setDraft(undefined); setWorkspace(event.target.value); setError(""); }} placeholder="目标设备上的文件夹" />
              {pickFolder && <button type="button" aria-label="选择工作区文件夹" title="选择工作区文件夹" disabled={saving}
                className="ui-icon-button shrink-0" onClick={() => {
                  void pickFolder(workspace.trim() || undefined).then((chosen) => {
                    if (chosen) { if (chosen !== workspace) setDraft(undefined); setWorkspace(chosen); setError(""); }
                  }).catch(() => setError("无法打开文件夹选择器，请重试。"));
                }}><FolderOpen size={16} aria-hidden="true" /></button>}
            </div>
            <p className="mt-2 text-[12px] leading-relaxed text-ink-secondary">
              {command ? "确认后可回到输入框发送草稿。" : "工作引擎使用上方模型，在所选文件夹中执行任务。"}
            </p>
            {canDelegate && selected?.installed && !busy && workspace.trim() && (
              <DelegationFields value={draft} disabled={saving} onChange={(value) => { setDraft(value); setError(""); }} />
            )}
          </>}</>}
          {thread.current?.engine === "dsh" && thread.current.sessionId && window.ogb?.workView && (
            <button type="button" className={cn(buttonStyle, "mt-2 text-accent-text hover:bg-control")} disabled={saving}
              onClick={(event) => {
                if (!targetCurrent()) return;
                openComputerPanelOn(dispatch, bot.id, "computer", event.currentTarget, event.detail === 0);
                askComputerPanelView(bot.id, "computer");
                close();
              }}><Monitor size={15} aria-hidden="true" />前往计算机面板</button>
          )}
        </>}
        {error && <p role="alert" className="mt-3 text-[12px] text-danger">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" disabled={saving} className={cn(buttonStyle, "text-ink-secondary hover:bg-raised")} onClick={close}>{running ? "关闭" : "取消"}</button>
          {running ? null : !thread && error
            ? <button type="button" className={cn(buttonStyle, "bg-accent text-white")} onClick={() => setReload((n) => n + 1)}>重试</button>
            : <button type="button" data-work-save="" disabled={!ready} className={cn(buttonStyle, "bg-accent text-white")} onClick={() => void save()}>
              {saving ? "正在保存…" : delegation ? "确认工作区和分工" : working ? "确认工作区" : "确定"}
            </button>}
        </div>
      </div>
    </div>, document.body,
  );
}
