import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, LoaderCircle, ShieldCheck } from "lucide-react";
import { api } from "@/state/api";
import { relayLink } from "@/lib/relay-server";
import { usePageVisible } from "@/lib/page-visible";

type Target = { botId: string; threadId: string; sessionId: string };
const phaseLabel = { idle: "未启用", observe: "等待观察", operate: "已观察窗口", verify: "等待核对结果" };
const permissionNames = { accessibility: "辅助功能", screenRecording: "屏幕录制" };
type Permission = keyof typeof permissionNames;
type State = {
  platform: "macos" | "windows" | "other";
  helper: boolean;
  busy: boolean;
  enabled: boolean;
  ready: boolean;
  unavailable?: boolean;
  phase: keyof typeof phaseLabel;
  accessibility?: boolean;
  screenRecording?: boolean;
  sessionLocked?: boolean | null;
  captureAvailable?: boolean;
  applications: { name: string; id: string }[];
  recent?: string[];
};
type Action = { action: "enable" | "disable" }
  | { action: "request" | "open"; permission: Permission }
  | { action: "revoke"; id: string };

const button = "shrink-0 rounded-md px-2 py-1 text-accent hover:bg-control focus-visible:ring-2 focus-visible:ring-accent/60 disabled:opacity-50";

function status(state: State) {
  if (state.platform === "other") return "当前系统沿用内置浏览器和计算机功能";
  if (!state.helper) return "缺少对应平台的 DSH 组件，请重新安装 DSH";
  if (state.busy) return "其他工作会话正在使用这台电脑";
  if (!state.enabled) return "未启用";
  if (state.unavailable) return "无法读取系统权限，桌面操作已暂停";
  if (state.ready) return phaseLabel[state.phase];
  if (state.platform === "macos") return "请完成系统授权";
  if (state.sessionLocked === true) return "请先解锁 Windows 桌面";
  if (state.sessionLocked !== false) return "无法确认桌面是否已解锁";
  return "当前桌面无法截屏";
}

export function WorkComputerAccess({ botId, threadId, sessionId }: Target) {
  return <ComputerControls key={JSON.stringify([botId, threadId, sessionId])}
    botId={botId} threadId={threadId} sessionId={sessionId} />;
}

// 按需读取。展开前不联系系统权限服务，远程会话也不会拿到本机的应用清单。
function ComputerControls({ botId, threadId, sessionId }: Target) {
  const [expanded, setExpanded] = useState(false);
  const [state, setState] = useState<State>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const active = useRef<AbortController | undefined>(undefined);
  const visible = usePageVisible();
  const remote = relayLink();
  const refresh = useCallback(async (action?: Action) => {
    if (active.current || relayLink()) return;
    const controller = new AbortController();
    active.current = controller;
    const path = "/api/work/bots/" + encodeURIComponent(botId) + "/threads/" + encodeURIComponent(threadId) + "/computer";
    setPending(true);
    setFailed(false);
    try {
      const next = await api<State>(action ? path : path + "?sessionId=" + encodeURIComponent(sessionId), {
        ...(action ? { method: "POST", body: JSON.stringify({ ...action, sessionId }) } : { background: true }),
        signal: controller.signal, timeoutMs: action?.action === "request" ? 95_000 : 25_000,
      });
      if (controller.signal.aborted || relayLink()) return;
      if (!next || !["macos", "windows", "other"].includes(next.platform) || !Array.isArray(next.applications)) {
        throw new Error("计算机状态不可用。");
      }
      setState(next);
    } catch {
      if (!controller.signal.aborted && !relayLink()) {
        setState(undefined);
        setFailed(true);
      }
    } finally {
      if (active.current === controller) {
        active.current = undefined;
        setPending(false);
      }
    }
  }, [botId, threadId, sessionId]);
  useEffect(() => {
    setPending(false);
    setFailed(false);
    setState(undefined);
    setExpanded(false);
    return () => { active.current?.abort(); active.current = undefined; };
  }, [remote]);
  useEffect(() => {
    if (!expanded || !visible || remote) return;
    void refresh();
    const onFocus = () => { void refresh(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [expanded, refresh, visible, remote]);
  useEffect(() => {
    if (remote || !expanded || !visible || !state?.enabled) return;
    const timer = setInterval(() => { void refresh(); }, 10_000);
    return () => clearInterval(timer);
  }, [expanded, remote, refresh, state?.enabled, visible]);
  if (remote) return null;
  return (
    <section className="mx-5 mb-2 rounded-xl bg-card text-[13px]" data-work-computer>
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-ink hover:bg-control focus-visible:ring-2 focus-visible:ring-accent/60">
        <ShieldCheck size={15} aria-hidden="true" />
        <span className="flex-1 text-left font-medium">电脑操作权限</span>
        {pending ? <LoaderCircle size={14} aria-label="正在读取" className="motion-safe:animate-spin" /> :
          <ChevronDown size={14} aria-hidden="true" className={expanded ? "rotate-180" : ""} />}
      </button>
      {expanded && (
        <div className="space-y-2 px-3 pb-3 text-ink-secondary">
          <div className="flex items-center gap-2">
            <span role="status" className="min-w-0 flex-1">
              {failed ? "请在运行 DSH 的电脑上重新确认工作会话。" : state ? status(state) : "正在读取授权状态…"}
            </span>
            <button type="button" className={button} disabled={pending} onClick={() => void refresh()}>刷新</button>
          </div>
          {state && state.platform !== "other" && state.helper && !state.busy && (
            <>
              <div>网页任务优先使用内置浏览器。启用后仅当前会话可操作这台电脑，首次访问应用时会单独询问。</div>
              <button type="button" className={button + " bg-control"} disabled={pending}
                onClick={() => void refresh({ action: state.enabled ? "disable" : "enable" })}>
                {state.enabled ? "停用电脑操作" : "为此会话启用"}
              </button>
              {state.enabled && state.platform === "macos" && !state.unavailable &&
                (["accessibility", "screenRecording"] as const).map(permission => (
                  <div key={permission} className="flex flex-wrap items-center gap-1">
                    <span className="flex-1">{permissionNames[permission]}</span>
                    {state[permission] ? "已允许" : (
                      <>
                        <button type="button" disabled={pending} className={button}
                          onClick={() => void refresh({ action: "request", permission })}>请求权限</button>
                        <button type="button" disabled={pending} className={button}
                          onClick={() => void refresh({ action: "open", permission })}>系统设置</button>
                      </>
                    )}
                  </div>
                ))}
              {state.enabled && !!state.recent?.length && (
                <div className="break-words text-[12px]">最近一分钟使用过的应用　{state.recent.join("、")}</div>
              )}
              {state.enabled && state.applications.length > 0 && (
                <div className="max-h-44 overflow-y-auto">
                  <div className="text-[12px]">已保存的应用权限。撤销会同时停用本次电脑操作。</div>
                  {state.applications.map(app => (
                    <div className="flex items-center gap-1" key={app.id}>
                      <span className="min-w-0 flex-1 truncate text-ink">{app.name}</span>
                      <button type="button" className={button} disabled={pending}
                        onClick={() => void refresh({ action: "revoke", id: app.id })}>撤销</button>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
