import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/state/api";
import { relayLink, type ServerLink } from "@/lib/relay-server";

const hosts = new WeakMap<ServerLink, number>();
let next = 0;

/** 只在本次渲染器内区分配对连接。相同 Bot、线程切换到另一台设备时也要丢弃旧预览。 */
export function extensionContext(host: ServerLink | null, bot: string, thread: string, refresh: number) {
  if (host && !hosts.has(host)) hosts.set(host, ++next);
  return JSON.stringify([host && hosts.get(host), bot, thread, refresh]);
}

function message(error: unknown) {
  const status = (error as { status?: number } | null)?.status;
  if (status === 401 || status === 403) return "当前设备没有扩展管理权限，请先确认配对和会话授权。";
  if (status === 404) return "当前服务尚未提供这项扩展能力，或已切换到其他会话。";
  if (status === 409) return "扩展版本、授权或会话状态已变化，请刷新后重新预览。";
  if (status === 413) return "清单文件过大，请核对文件大小。";
  if (error instanceof Error && error.name === "TimeoutError") return "等待服务响应超时，请刷新状态后再继续。";
  // 宿主可能来自用户自行配对的服务。仅展示简短中文说明，不展示堆栈、命令、URL 或认证信息。
  if (error instanceof Error && (status === 400 || status === 422) && /^[\p{Script=Han}\s。，、：；“”‘’（）《》？！\d]+$/u.test(error.message) && error.message.length <= 140) {
    return error.message;
  }
  return "无法完成操作，请检查服务连接、权限和版本要求。";
}

/** 每个已选会话的一次请求。切换目录或关闭页面后，迟到的响应不能触发确认或写回。 */
export function useExtensionChannel<T>(host: ServerLink | null, path: string, validate: (value: T) => boolean) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const available = useRef(false);

  const run = useCallback(async <R,>(read: (signal: AbortSignal) => Promise<R>, apply: (response: R) => void) => {
    if (!available.current || request.current) return;
    if (host !== relayLink()) {
      setData(undefined);
      setError("已切换设备，请刷新目录。");
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const value = await read(controller.signal);
      if (!controller.signal.aborted && host === relayLink()) apply(value);
    } catch (error) {
      if (!controller.signal.aborted && host === relayLink()) {
        const status = (error as { status?: number } | null)?.status;
        if (status === 401 || status === 403 || status === 409) setData(undefined);
        setError(message(error));
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
        if (host !== relayLink()) {
          setData(undefined);
          setError("已切换设备，请刷新目录。");
        }
      }
    }
  }, [host]);

  const accept = useCallback((response: T) => {
    if (!validate(response)) throw new Error("扩展状态与当前会话不一致。");
    setData(response);
  }, [validate]);
  const reload = useCallback(() => run(signal => api<T>(path, { signal, timeoutMs: 30_000 }), accept), [run, path, accept]);
  useEffect(() => {
    available.current = true;
    void reload();
    return () => {
      available.current = false;
      request.current?.abort();
      request.current = null;
    };
  }, [reload]);

  return { data, error, busy, reload, run, accept };
}
