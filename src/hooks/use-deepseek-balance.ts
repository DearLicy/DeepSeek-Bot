import { useCallback, useSyncExternalStore } from "react";
import { pageHidden } from "@/lib/cloud-power";
import { api, ApiError } from "@/state/api";
import { DeepSeekBalanceError, deepSeekBalanceSnapshot, type DeepSeekBalanceSnapshot } from "../../shared/deepseek/balance";

interface BalanceState {
  data?: DeepSeekBalanceSnapshot;
  busy: boolean;
  error?: string;
}

const empty: BalanceState = { busy: false };
const watchers = new Map<string, ReturnType<typeof watchAccount>>();
const pollMs = 60_000;

function asBalanceError(cause: unknown) {
  if (cause instanceof DeepSeekBalanceError) return cause;
  if (cause instanceof ApiError) {
    if (cause.status === 401 || cause.status === 403) return new DeepSeekBalanceError("forbidden");
    if (cause.status === 409) return new DeepSeekBalanceError("changed");
    return DeepSeekBalanceError.fromCode(cause.body?.code);
  }
  return new DeepSeekBalanceError(cause instanceof Error && cause.name === "TimeoutError" ? "timeout" : "network");
}

// 多个入口共用这一次查询。最后一个入口移除时中止请求，余额不会写入浏览器存储。
function watchAccount(revision: string) {
  const listeners = new Set<() => void>();
  let state = empty;
  let pending: AbortController | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const publish = (next: BalanceState) => {
    state = next;
    for (const notify of listeners) notify();
  };
  const refresh = async (manual = false) => {
    if (!listeners.size || pending || pageHidden()) return;
    const request = pending = new AbortController();
    publish({ ...state, busy: true });
    try {
      const value = await api<unknown>("/api/deepseek/balance", {
        background: !manual, cache: "no-store", signal: request.signal, timeoutMs: 16_000,
      });
      if (pending !== request) return;
      const result = deepSeekBalanceSnapshot.safeParse(value);
      if (!result.success) throw new DeepSeekBalanceError("response");
      if (result.data.revision !== revision) throw new DeepSeekBalanceError("changed");
      publish({ data: result.data, busy: false });
    } catch (cause) {
      if (pending !== request) return;
      const error = asBalanceError(cause);
      const clear = ["changed", "forbidden", "missing", "invalid"].includes(error.code);
      publish({ data: clear ? undefined : state.data, error: error.message, busy: false });
    } finally {
      if (pending === request) pending = undefined;
    }
  };

  const resume = () => {
    clearInterval(timer);
    if (pageHidden()) return;
    void refresh();
    timer = setInterval(() => { void refresh(); }, pollMs);
  };
  const subscribe = (notify: () => void) => {
    listeners.add(notify);
    if (listeners.size === 1) {
      document.addEventListener("visibilitychange", resume);
      window.addEventListener("focus", resume);
      resume();
    }
    return () => {
      listeners.delete(notify);
      if (listeners.size) return;
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      clearInterval(timer);
      watchers.delete(revision);
      pending?.abort();
      pending = undefined;
      state = empty;
    };
  };
  return { subscribe, refresh, read: () => state };
}

export function useDeepSeekBalance(revision: string) {
  const subscribe = useCallback((notify: () => void) => {
    let account = watchers.get(revision);
    if (!account) {
      account = watchAccount(revision);
      watchers.set(revision, account);
    }
    return account.subscribe(notify);
  }, [revision]);
  // 渲染时直接按账户版本取值，切换时第一帧就不会显示上个账户的数据。
  const state = useSyncExternalStore(subscribe, () => watchers.get(revision)?.read() ?? empty, () => empty);
  return { ...state, refresh: () => { void watchers.get(revision)?.refresh(true); } };
}
