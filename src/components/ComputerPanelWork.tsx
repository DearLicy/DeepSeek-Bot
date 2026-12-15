import { PagesWorkView } from "./PagesWorkView";
import { WorkComputerAccess } from "./WorkComputerAccess";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Loader2, PanelTop } from "lucide-react";
import { cn } from "@/lib/cn";
import { followBounds } from "@/lib/follow-bounds";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useNativeViewObscured } from "@/lib/native-view-obscured";
import { usePageVisible } from "@/lib/page-visible";
import { relayLink } from "@/lib/relay-server";
import { getWorkThread } from "@/state/work";
import { TAB_PANEL_FOCUS, tabPanelProps } from "./computer-panel-tabs";

type Target = { botId: string; threadId: string };
type Session = { sessionId: string; model: string };
type Bridge = NonNullable<NonNullable<Window["ogb"]>["workView"]>;

/** 计算机面板读取现有会话。只有用户主动打开时才向本机主进程申请接管。 */
export function ComputerPanelWork({ botId, threadId, busy, children }: Target & { busy: boolean; children: ReactNode }) {
  const visible = usePageVisible();
  const link = relayLink();
  const [session, setSession] = useState<(Session & { link: typeof link }) | null>(null);
  useEffect(() => {
    if (!visible || !botId || !threadId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const state = await getWorkThread(botId, threadId, signal, true).catch(() => null);
      if (signal.aborted || link !== relayLink()) return;
      const current = state?.current;
      // 实际写入第一条消息前，DSH 可能把会话当作可替换的空白草稿。
      const ready = state?.confirmed && state.engine === "dsh" && current?.engine === "dsh" && current.sessionId
        && ["running", "completed", "failed", "cancelled"].includes(current.phase);
      setSession(ready ? { sessionId: current.sessionId!, model: current.model, link } : null);
      if (busy || (state?.confirmed && state.engine === "dsh")) timer = setTimeout(read, busy ? 3_000 : 12_000);
    };
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [botId, threadId, busy, visible, link]);
  if (!session || session.link !== link) return children;
  return (
    <SessionPanel key={session.sessionId} botId={botId} threadId={threadId} {...session}>
      {children}
    </SessionPanel>
  );
}

function SessionPanel({ botId, threadId, sessionId, model, children }: Target & Session & { children: ReactNode }) {
  const bridge = relayLink() ? undefined : window.ogb?.workView;
  const [open, setOpen] = useState(false);
  if (!bridge) return <PagesWorkView botId={botId} threadId={threadId} sessionId={sessionId} model={model}>{children}</PagesWorkView>;
  const active = open && bridge;
  return (
    <>
      <div className="mx-5 mb-2 flex items-center gap-2 rounded-xl bg-card px-3 py-2 text-[13px]" data-work-session>
        <PanelTop size={15} aria-hidden="true" className="shrink-0 text-ink-secondary" />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium text-ink">DSH · {model}</div>
          <div className="text-[12px] text-ink-secondary">
            {active ? "隐藏后任务继续运行" : "查看当前会话的工具、文件和审批"}
          </div>
        </div>
        {bridge && (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 font-medium text-accent hover:bg-control focus-visible:ring-2 focus-visible:ring-accent/60">
            {open ? "隐藏 DSH" : "接管 DSH"}
            {!open && <ChevronRight size={13} aria-hidden="true" />}
          </button>
        )}
      </div>
      {bridge && !active && <WorkComputerAccess botId={botId} threadId={threadId} sessionId={sessionId} />}
      {active
        ? <NativeView bridge={active} botId={botId} threadId={threadId} sessionId={sessionId} />
        : children}
    </>
  );
}

function NativeView({ bridge, botId, threadId, sessionId }: Target & { bridge: Bridge; sessionId: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<"opening" | "ready" | "failed">("opening");
  const visible = usePageVisible();
  const advanced = useAdvancedMode();
  const obscured = useNativeViewObscured(false);
  const shown = useRef(false);
  const place = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    let live = true;
    const viewId = crypto.randomUUID();
    setPhase("opening");
    const failed = () => { if (live) setPhase("failed"); };
    const detach = bridge.onLost?.((lost) => { if (lost === viewId) failed(); });
    void bridge.open({ viewId, botId, threadId, sessionId }).then((ok) => {
      if (live) setPhase(ok ? "ready" : "failed");
    }, failed);
    const layout = () => {
      const rect = element.getBoundingClientRect();
      const bounds = shown.current && rect.width >= 1 && rect.height >= 1
        ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height } : null;
      void bridge.layout({ viewId, bounds }).then((ok) => { if (!ok) failed(); }, failed);
    };
    place.current = layout;
    const stop = followBounds(element, layout);
    return () => {
      live = false;
      detach?.();
      stop();
      place.current = () => {};
      void bridge.hide({ viewId }).catch(() => {});
    };
  }, [bridge, botId, threadId, sessionId, attempt]);
  useLayoutEffect(() => {
    shown.current = visible && !obscured && phase !== "failed";
    place.current();
  }, [visible, obscured, phase, attempt]);
  // 简洁模式的 EdgePull 在窗口右侧保留 w-8 热区。原生视图与它相交时会被当作弹窗下的内容隐藏。
  return (
    <div {...tabPanelProps("computer")} ref={host} data-native-view-host data-work-view={phase}
      className={cn("mx-3 mb-3 flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-[13px] text-ink-secondary",
        !advanced && "md:mr-8", TAB_PANEL_FOCUS)}>
      {phase === "opening" && (
        <div role="status" className="flex items-center gap-2">
          <Loader2 size={15} className="motion-safe:animate-spin" aria-hidden="true" /> 正在打开当前 DSH 会话
        </div>
      )}
      {phase === "failed" && (
        <>
          <div role="alert">无法打开当前会话，请检查工作区和模型授权。</div>
          <button type="button" className="rounded-md px-3 py-1.5 text-accent hover:bg-control" onClick={() => setAttempt(attempt + 1)}>
            重新打开
          </button>
        </>
      )}
    </div>
  );
}
