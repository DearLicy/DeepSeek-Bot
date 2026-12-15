import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { createDeepSeekBalanceRoutes, deepSeekRevision } from "./deepseek-balance.ts";
import { PASS } from "./pass.ts";

const first = "first-credential-same";
const second = "second-credential-same";
const balance = () => Response.json({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "11.01" }] });
afterEach(() => { deepSeekRevision(); });

function fixture(fetcher: typeof fetch) {
  const cfg = { key: first, allowed: true };
  const route = createDeepSeekBalanceRoutes({ key: () => cfg.key, allowed: () => cfg.allowed, fetcher });
  async function call(method = "GET", path = "/api/deepseek/balance") {
    const json = vi.fn(), setHeader = vi.fn();
    const out = await route({
      req: {} as IncomingMessage, res: { setHeader } as unknown as ServerResponse,
      url: new URL(path, "http://127.0.0.1"), auth: { kind: "loopback", scopes: ["admin"] },
      method, path, json, readBody: vi.fn(),
    });
    return { out, status: json.mock.calls[0]?.[1], body: json.mock.calls[0]?.[2], setHeader };
  }
  return { cfg, call };
}

it("仅受理管理员读取并禁止缓存，无权及密钥缺失时不触达上游", async () => {
  const fetcher = vi.fn(async () => balance());
  const { cfg, call } = fixture(fetcher);
  expect((await call("GET", "/api/config")).out).toBe(PASS);
  expect((await call("POST")).status).toBe(405);
  cfg.allowed = false;
  const forbidden = await call();
  expect(forbidden.status).toBe(403);
  expect(forbidden.setHeader).toHaveBeenCalledWith("cache-control", "private, no-store");
  cfg.allowed = true;
  cfg.key = "";
  expect(await call()).toMatchObject({ status: 409, body: { code: "missing" } });
  expect(fetcher).not.toHaveBeenCalled();
});

it("同一密钥重复读取使用相同随机编号，换密钥、换回和删除均清退旧编号", () => {
  const a = deepSeekRevision(first);
  expect(a).toMatch(/^[0-9a-f]{32}$/);
  expect(deepSeekRevision(first)).toBe(a);
  expect(deepSeekRevision(second)).not.toBe(a);
  const b = deepSeekRevision(first);
  expect(b).not.toBe(a);
  expect(deepSeekRevision("")).toBeUndefined();
  expect(deepSeekRevision(first)).not.toBe(b);
});

it("多个窗口共用进行中的查询，返回后重新请求，结果不带凭据", async () => {
  const fetcher = vi.fn(async () => balance());
  const { call } = fixture(fetcher);
  const results = await Promise.all([call(), call(), call()]);
  expect(fetcher).toHaveBeenCalledOnce();
  for (const { body, status } of results) {
    expect(status).toBe(200);
    expect(body).toMatchObject({ revision: deepSeekRevision(first), available: true, checkedAt: expect.any(Number),
      accounts: [{ currency: "CNY", total: "11.01" }] });
    expect(JSON.stringify(body)).not.toContain(first);
  }
  await call();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("换密钥后立刻取消旧请求，旧请求结束时不清掉新请求", async () => {
  const resolvers: Array<(response: Response) => void> = [];
  const fetcher = vi.fn((_url: Parameters<typeof fetch>[0], _init?: RequestInit) =>
    new Promise<Response>(resolve => resolvers.push(resolve)));
  const { cfg, call } = fixture(fetcher);
  const old = call();
  const signal = fetcher.mock.calls[0]![1]!.signal;
  cfg.key = second;
  const current = deepSeekRevision(cfg.key);
  expect(signal?.aborted).toBe(true);
  const newer = call();
  resolvers[0]!(balance());
  expect(await old).toMatchObject({ status: 409, body: { code: "changed" } });
  const other = call();
  expect(fetcher).toHaveBeenCalledTimes(2);
  resolvers[1]!(balance());
  for (const result of await Promise.all([newer, other])) expect(result.body.revision).toBe(current);
});

it("等待期间撤销授权或改动配置，对原请求隐藏余额", async () => {
  for (const revoke of [true, false]) {
    const { cfg, call } = fixture(async () => balance());
    const result = call();
    if (revoke) cfg.allowed = false;
    else cfg.key = second;
    const reply = await result;
    expect(reply.status).toBe(revoke ? 403 : 409);
    expect(reply.body).not.toHaveProperty("accounts");
  }
});
