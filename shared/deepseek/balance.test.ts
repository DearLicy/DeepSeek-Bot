import { describe, expect, it, vi } from "vitest";
import { DeepSeekBalanceError, fetchDeepSeekBalance } from "./balance.ts";

const key = "official-fixture";
const cny = { currency: "CNY", total_balance: "102.340000", granted_balance: "2.34", topped_up_balance: "100.000000" };
const usd = { currency: "USD", total_balance: "-0.00000001", granted_balance: "0", topped_up_balance: "-0.00000001" };

describe("DeepSeek 官方余额", () => {
  it("只向官方地址发送密钥，分币种保留金额、负值、小数位与不可用标记", async () => {
    const fetcher = vi.fn(async (_url: Parameters<typeof fetch>[0], _init?: RequestInit) =>
      Response.json({ is_available: false, balance_infos: [{ ...cny, key }, usd], debug: key }));
    const result = await fetchDeepSeekBalance({ key, fetcher });
    expect(result).toEqual({ available: false, accounts: [
      { currency: "CNY", total: "102.340000", granted: "2.34", toppedUp: "100.000000" },
      { currency: "USD", total: "-0.00000001", granted: "0", toppedUp: "-0.00000001" },
    ] });
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://api.deepseek.com/user/balance");
    expect(init).toMatchObject({ method: "GET", cache: "no-store", redirect: "error", credentials: "omit", referrerPolicy: "no-referrer" });
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${key}`);
  });

  it("缺失的充值和赠金明细不会视为零", async () => {
    const fetcher = async () => Response.json({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: 0 }] });
    const result = await fetchDeepSeekBalance({ key, fetcher });
    expect(result.accounts[0]?.total).toBe("0");
    expect(result.accounts[0]?.toppedUp).toBeUndefined();
    expect(result.accounts[0]?.granted).toBeUndefined();
  });

  it("拒绝重复币种、无效金额、非布尔可用状态及超限响应", async () => {
    for (const raw of [
      { is_available: "false", balance_infos: [cny] },
      { is_available: true, balance_infos: [] },
      { is_available: true, balance_infos: [cny, cny] },
      { is_available: true, balance_infos: [{ ...usd, currency: "<script>" }] },
      { is_available: true, balance_infos: [{ ...usd, total_balance: "1.2e4" }] },
      { is_available: true, balance_infos: [{ ...usd, granted_balance: null }] },
      { is_available: true, balance_infos: [usd], padding: "x".repeat(65_536) },
    ]) {
      await expect(fetchDeepSeekBalance({ key, fetcher: async () => Response.json(raw) })).rejects.toMatchObject({ code: "response" });
    }
  });

  it("密钥不合法和取消时都不会发出网络请求", async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(fetchDeepSeekBalance({ key: " ", fetcher })).rejects.toMatchObject({ code: "missing" });
    await expect(fetchDeepSeekBalance({ key: "demo\nheader", fetcher })).rejects.toMatchObject({ code: "invalid" });
    await expect(fetchDeepSeekBalance({ key, signal: AbortSignal.abort(key), fetcher })).rejects.toMatchObject({ code: "changed" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("上游认证失败不会误触本机会话退出，所有错误只保留中文分类", async () => {
    for (const [status, code] of [[401, "invalid"], [403, "invalid"], [429, "limited"], [500, "network"]] as const) {
      const error = await fetchDeepSeekBalance({ key, fetcher: async () => new Response(key, { status }) }).catch(e => e);
      expect(error).toBeInstanceOf(DeepSeekBalanceError);
      expect(error.code).toBe(code);
      expect(error.message).not.toContain(key);
      expect([401, 403]).not.toContain(error.status);
    }
    await expect(fetchDeepSeekBalance({ key, fetcher: async () => { throw new Error(key); } }))
      .rejects.toMatchObject({ message: new DeepSeekBalanceError("network").message });
  });
});
