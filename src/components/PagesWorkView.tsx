import { useEffect, useState, type ReactNode } from "react";
import { ChevronRight, Loader2, PanelTop } from "lucide-react";
import { relayLink, serverFetch } from "@/lib/relay-server";
import { usePageVisible } from "@/lib/page-visible";
import { pairedPage } from "../pages-pair/client";
import { TAB_PANEL_FOCUS, tabPanelProps } from "./computer-panel-tabs";

type Props = { botId: string; threadId: string; sessionId: string; model: string; children: ReactNode };
const button = "inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 font-medium text-accent hover:bg-control focus-visible:ring-2 focus-visible:ring-accent/60";

export function PagesWorkView(props: Props) {
  return <BrowserView key={JSON.stringify([props.botId, props.threadId, props.sessionId])} {...props} />;
}

function BrowserView({ botId, threadId, sessionId, model, children }: Props) {
  const visible = usePageVisible();
  const link = relayLink();
  const pair = pairedPage();
  const permitted = !pair || (pair.view && pair.botId === botId && pair.threadId === threadId);
  const [state, setState] = useState<"idle" | "confirm" | "watching" | "failed" | "expired">("idle");
  const [frame, setFrame] = useState<string>();
  const [source, setSource] = useState(link);
  const watching = state === "watching" && visible && link === source && permitted;
  useEffect(() => {
    if (!watching) {
      setFrame(undefined);
      if (!visible || source !== link) setState("idle");
      return;
    }
    const path = "/api/work/bots/" + encodeURIComponent(botId) + "/threads/" + encodeURIComponent(threadId) + "/preview";
    const controller = new AbortController();
    let previewId: string | undefined;
    let image: string | undefined;
    let refresh: ReturnType<typeof setTimeout> | undefined;
    let expires: ReturnType<typeof setTimeout> | undefined;
    const active = () => source === relayLink() && !controller.signal.aborted;
    const send = async (action: "open" | "frame" | "close") => {
      if (source !== relayLink()) throw new Error();
      const signal = action === "close" ? AbortSignal.timeout(5_000)
        : AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]);
      const response = await serverFetch(path, {
        method: "POST", signal, cache: "no-store", redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, sessionId, ...(action === "open" ? { confirm: true } : { previewId }) }),
      });
      if (!response.ok) {
        // 接口仅返回有限的中文状态，读取完错误响应再释放连接。
        await response.text().catch(() => {});
        throw new Error();
      }
      return response;
    };
    const failed = () => { if (active()) setState("failed"); };
    const next = async () => {
      const response = await send("frame");
      if (response.headers.get("content-type") !== "image/png") throw new Error();
      const png = await response.blob();
      if (!png.size || png.size > 3_000_000) throw new Error();
      if (!active()) return;
      const previous = image;
      image = URL.createObjectURL(png);
      setFrame(image);
      if (previous) URL.revokeObjectURL(previous);
      refresh = setTimeout(() => void next().catch(failed), 2_500);
    };
    const start = async () => {
      const result = await (await send("open")).json();
      if (!active()) return;
      if (typeof result?.previewId !== "string" || !/^[a-f0-9-]{36}$/.test(result.previewId) ||
          !Number.isSafeInteger(result.lifetimeMs) || result.lifetimeMs <= 0 || result.lifetimeMs > 300_000) throw new Error();
      previewId = result.previewId;
      expires = setTimeout(() => { if (active()) setState("expired"); }, result.lifetimeMs);
      await next();
    };
    void start().catch(failed);
    return () => {
      controller.abort();
      clearTimeout(refresh);
      clearTimeout(expires);
      if (image) URL.revokeObjectURL(image);
      if (previewId && source === relayLink()) void send("close").catch(() => {});
    };
  }, [watching, visible, source, link, botId, threadId, sessionId]);

  return (
    <>
      <section className="mx-5 mb-2 rounded-xl bg-card px-3 py-2 text-[13px]" data-work-session>
        <div className="flex items-center gap-2">
          <PanelTop size={15} aria-hidden="true" className="shrink-0 text-ink-secondary" />
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium text-ink">DSH · {model}</div>
            <div className="text-[12px] text-ink-secondary" role="status">
              {!permitted ? "此设备未获画面授权，可在聊天中查看进度" :
                watching ? "只读画面，审批和停止请在聊天中操作" :
                state === "failed" ? "无法查看，请检查设备授权。仍可在聊天中查看进度。" :
                state === "expired" ? "本次查看已到期，工作仍会继续" : "查看当前会话的原生画面"}
            </div>
          </div>
          {permitted && state !== "confirm" && (
            <button type="button" className={button} aria-expanded={watching} data-work-preview-toggle
              onClick={() => { setSource(link); setState(watching ? "idle" : "confirm"); }}>
              {watching ? "隐藏 DSH" : "查看 DSH"}
              {!watching && <ChevronRight size={13} aria-hidden="true" />}
            </button>
          )}
        </div>
        {permitted && state === "confirm" && (
          <div className="mt-2 border-t border-hairline/40 pt-2">
            <p className="text-ink-secondary">允许此设备查看当前 DSH 对话画面 5 分钟？切换会话或离开页面会结束查看。</p>
            <div className="mt-1 flex justify-end gap-1">
              <button type="button" className={button} onClick={() => setState("idle")}>取消</button>
              <button type="button" className={button} data-work-preview-confirm onClick={() => setState("watching")}>确认查看</button>
            </div>
          </div>
        )}
      </section>
      {watching ? (
        <div {...tabPanelProps("computer")} className={"mx-3 mb-3 flex min-h-0 flex-1 items-center justify-center overflow-auto " + TAB_PANEL_FOCUS}>
          {frame ? <img src={frame} alt="当前 DSH 会话的只读画面" draggable={false} data-work-preview
            className="max-h-full max-w-full rounded-lg object-contain" onError={() => setState("failed")} />
            : <div role="status" className="flex items-center gap-2 text-[13px] text-ink-secondary">
              <Loader2 size={15} aria-hidden="true" className="motion-safe:animate-spin" /> 正在核对当前会话
            </div>}
        </div>
      ) : children}
    </>
  );
}
