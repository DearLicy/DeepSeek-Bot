import { createHmac, randomBytes } from "node:crypto";
import { DeepSeekBalanceError, fetchDeepSeekBalance } from "../../shared/deepseek/balance.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./pass.ts";

// 同一宿主只有一个官方账户。指纹仅在进程内比较，渲染端每次换密钥都收到新的随机编号。
const salt = randomBytes(32);
let account: { fingerprint: string; revision: string; cancel: AbortController } | undefined;

export function deepSeekRevision(key?: string): string | undefined {
  const normalized = key?.trim();
  const fingerprint = normalized ? createHmac("sha256", salt).update(normalized).digest("hex") : undefined;
  if (fingerprint !== account?.fingerprint) {
    const previous = account;
    account = fingerprint ? { fingerprint, revision: randomBytes(16).toString("hex"), cancel: new AbortController() } : undefined;
    previous?.cancel.abort();
  }
  return account?.revision;
}

export function deepSeekAccountSignal(): AbortSignal | undefined {
  return account?.cancel.signal;
}

export function createDeepSeekBalanceRoutes(deps: {
  key(): string | undefined;
  allowed(auth: RequestAuth): boolean;
  fetcher?: typeof fetch;
}): RouteHandler {
  let pending: { revision: string; result: ReturnType<typeof fetchDeepSeekBalance> } | undefined;
  return async ({ path, method, res, auth, json }) => {
    if (path !== "/api/deepseek/balance") return PASS;
    res.setHeader("cache-control", "private, no-store");
    if (method !== "GET") return json(res, 405, { error: "余额只支持读取。" });
    const fail = (error: DeepSeekBalanceError) => json(res, error.status, { code: error.code, error: error.message });
    if (!deps.allowed(auth)) return fail(new DeepSeekBalanceError("forbidden"));
    const key = deps.key()?.trim();
    const revision = deepSeekRevision(key);
    if (!key || !revision || !account) return fail(new DeepSeekBalanceError("missing"));
    const signal = account.cancel.signal;
    if (pending?.revision !== revision) {
      pending = { revision, result: fetchDeepSeekBalance({ key, signal, fetcher: deps.fetcher }) };
    }
    // 多个受信窗口可以合用同一笔查询。返回时再次核对发起窗口的权限和账户。
    const request = pending;
    const balance = await request.result.catch((error: unknown) =>
      error instanceof DeepSeekBalanceError ? error : new DeepSeekBalanceError("network"));
    if (pending === request) pending = undefined;
    if (!deps.allowed(auth)) return fail(new DeepSeekBalanceError("forbidden"));
    if (signal.aborted || deepSeekRevision(deps.key()) !== revision) return fail(new DeepSeekBalanceError("changed"));
    if (balance instanceof DeepSeekBalanceError) return fail(balance);
    return json(res, 200, { revision, ...balance, checkedAt: Date.now() });
  };
}
