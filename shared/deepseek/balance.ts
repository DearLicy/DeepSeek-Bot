import { z } from "zod";
import { readDeepSeekJson } from "./json.ts";

// https://api-docs.deepseek.com/zh-cn/api/get-user-balance/
// 保留不同币种的原始金额和小数位，禁止从余额推算费用或汇率。
const money = z.union([z.string(), z.number()]).transform(String).pipe(z.string().max(64).regex(/^-?\d+(?:\.\d+)?$/));
const currency = z.string().regex(/^[A-Z]{3}$/);
const account = z.object({ currency, total: money, granted: money.optional(), toppedUp: money.optional() });
const balances = z.object({
  available: z.boolean(),
  accounts: z.array(account).min(1).max(32).refine(rows => new Set(rows.map(row => row.currency)).size === rows.length),
});
const official = z.object({
  is_available: z.boolean(),
  balance_infos: z.array(z.object({
    currency, total_balance: money, granted_balance: money.optional(), topped_up_balance: money.optional(),
  })).min(1).max(32),
}).transform(value => ({
  available: value.is_available,
  accounts: value.balance_infos.map(row => ({
    currency: row.currency, total: row.total_balance, granted: row.granted_balance, toppedUp: row.topped_up_balance,
  })),
}));

export const deepSeekBalanceSnapshot = balances.extend({
  revision: z.string().min(1).max(128),
  checkedAt: z.number().int().min(0).max(8_640_000_000_000_000),
});

export type DeepSeekBalanceSnapshot = z.infer<typeof deepSeekBalanceSnapshot>;
export type DeepSeekBalanceData = z.infer<typeof balances>;

const failures = {
  forbidden: [403, "只有管理员可以查询账户余额。"],
  missing: [409, "请先设置 DeepSeek 官方密钥。"],
  changed: [409, "账户已切换，正在等待新配置。"],
  invalid: [422, "请检查 DeepSeek 官方密钥及其权限。"],
  limited: [429, "查询过于频繁，请稍后再试。"],
  response: [502, "未收到有效的余额明细。"],
  network: [503, "暂时无法连接 DeepSeek，请稍后重试。"],
  timeout: [504, "查询余额超时，请稍后重试。"],
} as const;
type BalanceErrorCode = keyof typeof failures;

export class DeepSeekBalanceError extends Error {
  readonly code: BalanceErrorCode;
  readonly status: number;

  constructor(code: BalanceErrorCode) {
    const [status, message] = failures[code];
    super(message);
    this.name = "DeepSeekBalanceError";
    this.code = code;
    this.status = status;
  }

  static fromCode(code: unknown) {
    return new DeepSeekBalanceError(typeof code === "string" && Object.hasOwn(failures, code) ? code as BalanceErrorCode : "network");
  }
}

/** 仅向官方接口查询。无论成功还是失败，都不向界面透传上游响应、请求头或底层异常。 */
export async function fetchDeepSeekBalance({ key, signal, fetcher = fetch }: {
  key: string;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<DeepSeekBalanceData> {
  const token = key.trim();
  if (!token) throw new DeepSeekBalanceError("missing");
  if (!/^[!-~]+$/.test(token)) throw new DeepSeekBalanceError("invalid");
  const deadline = AbortSignal.timeout(15_000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    stop.throwIfAborted();
    const response = await fetcher("https://api.deepseek.com/user/balance", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: stop,
    });
    if (!response.ok || response.redirected) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) throw new DeepSeekBalanceError("invalid");
      if (response.status === 429) throw new DeepSeekBalanceError("limited");
      throw new DeepSeekBalanceError("network");
    }
    const raw = await readDeepSeekJson(response, 64 * 1024, stop).catch(() => null);
    stop.throwIfAborted();
    const parsed = official.safeParse(raw);
    if (!parsed.success) throw new DeepSeekBalanceError("response");
    const result = balances.safeParse(parsed.data);
    if (!result.success) throw new DeepSeekBalanceError("response");
    return result.data;
  } catch (error) {
    if (signal?.aborted) throw new DeepSeekBalanceError("changed");
    if (deadline.aborted) throw new DeepSeekBalanceError("timeout");
    if (error instanceof DeepSeekBalanceError) throw error;
    throw new DeepSeekBalanceError("network");
  }
}
