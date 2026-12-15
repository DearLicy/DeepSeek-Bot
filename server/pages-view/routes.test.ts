import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import type { RequestAuth } from "../request-auth.ts";
import type { WorkSession } from "../work/sessions.ts";
import { loginEndpoint, viewGate } from "./renderer.ts";
import { createPagesWorkPreview } from "./routes.ts";

const testLogin = "http://127.0.0.1:17001/?token=test-only";
const stop: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(stop.splice(0).map(f => f()));
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function fixture() {
  const device = randomUUID(), revision = randomUUID(), sessionId = randomUUID();
  const settings = { live: true, revision: String(revision), confirmed: true, now: 1_000, login: testLogin };
  const grant = new AbortController();
  const row: WorkSession = {
    hostId: "host", workspaceId: "workspace", workspace: "/project", engine: "dsh", sessionId,
    botId: "bot", threadId: "thread", turnId: "turn", requestId: "request", phase: "running",
    model: "deepseek-flash", instanceId: "deepseekOfficial", seq: 2, replySeq: 1,
  };
  const paired: Extract<RequestAuth, { kind: "session" }> = {
    kind: "session", via: "bearer", scopes: ["client"],
    session: {
      id: device, label: "测试设备", scopes: ["client"], createdAt: 1, lastSeenAt: 1, expiresAt: 60_000,
      tokenHash: "0".repeat(64),
      pages: { origin: "https://example.invalid", server: "https://host.invalid", botId: "bot", threadId: "thread", revision, view: true },
    },
  };
  const close = vi.fn(async () => {});
  const frame = vi.fn(async () => Buffer.from("只读画面"));
  const open = vi.fn(async () => ({ frame, close }));
  const view = vi.fn(async () => settings.login);
  const host = createPagesWorkPreview({
    now: () => settings.now,
    allowed: () => settings.live, canEdit: (_, bot, thread) => bot === "bot" && thread === "thread",
    current: () => row, view, open, secret: () => false,
    settings: {
      read: () => ({ mode: "work", engine: "dsh", workspace: "/project", confirmed: settings.confirmed }),
      revision: () => settings.revision, signal: () => grant.signal,
    },
  });
  stop.push(host.close);
  const path = "/api/work/bots/bot/threads/thread/preview";
  async function send(body: object, auth: RequestAuth = paired, method = "POST", search = "") {
    const json = vi.fn(), writeHead = vi.fn(), end = vi.fn(), setHeader = vi.fn();
    const res = Object.assign(new EventEmitter(), { setHeader, writeHead, end });
    await host.route({
      path, url: new URL(path + search, "https://host.invalid"), method, auth, json,
      req: {} as IncomingMessage, res: res as unknown as ServerResponse,
      readBody: vi.fn(async () => ({ sessionId, ...body })),
    });
    expect(setHeader).toHaveBeenCalledWith("cache-control", "private, no-store");
    return {
      status: json.mock.calls[0]?.[1] ?? writeHead.mock.calls[0]?.[0],
      body: json.mock.calls[0]?.[2], bytes: end.mock.calls[0]?.[0], headers: writeHead.mock.calls[0]?.[1],
    };
  }
  const confirm = { action: "open", confirm: true };
  const start = async (auth?: RequestAuth) => {
    const response = await send(confirm, auth);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ previewId: expect.any(String), lifetimeMs: 300_000 });
    expect(JSON.stringify(response.body)).not.toContain("token");
    return { action: "frame", previewId: response.body.previewId };
  };
  return { row, host, frame, close, open, view, send, start, settings, paired, confirm, grant };
}

it("只有当前浏览器设备二次确认后才能读图，关闭后旧编号失效，设备之间不可借用", async () => {
  const { paired, send, start, view, open, close } = fixture();
  const request = await start();
  expect(open).not.toHaveBeenCalled();
  expect(view).not.toHaveBeenCalled();
  expect((await send(request, { ...paired, session: { ...paired.session, id: "other" } })).status).toBe(409);
  const frame = await send(request);
  expect(frame.headers).toEqual({ "content-type": "image/png", "content-length": frame.bytes.length });
  expect(frame.bytes.toString()).toBe("只读画面");
  expect(open).toHaveBeenCalledTimes(1);
  expect((await send({ ...request, action: "close" })).status).toBe(200);
  expect((await send(request)).status).toBe(409);
  expect(close).toHaveBeenCalledTimes(1);
});

it("仅允许自托管管理员或明确获准的单线程网页，拒绝流票据、普通设备、其他线程和回环调用", async () => {
  const { send, paired, start, confirm, open } = fixture();
  for (const auth of [
    { kind: "loopback", scopes: ["admin"] },
    { ...paired, via: "ticket" },
    { ...paired, session: { ...paired.session, pages: undefined } },
    { ...paired, session: { ...paired.session, pages: { ...paired.session.pages!, view: false } } },
    { ...paired, session: { ...paired.session, pages: { ...paired.session.pages!, threadId: "other" } } },
    { ...paired, session: { ...paired.session, pages: { ...paired.session.pages!, revision: randomUUID() } } },
  ] satisfies RequestAuth[]) expect((await send(confirm, auth)).status).toBe(403);
  const owner = { ...paired, via: "cookie", scopes: ["admin"], session: { ...paired.session, pages: undefined } } satisfies RequestAuth;
  expect((await send(await start(owner), owner)).status).toBe(200);
  expect(open).toHaveBeenCalledTimes(1);
});

it("不提供网址、脚本、输入、代理或其他会话的传参入口", async () => {
  const { confirm, send, open, view } = fixture();
  for (const body of [
    { action: "open" }, { ...confirm, confirm: false }, { ...confirm, url: testLogin }, { action: "execute" },
    { action: "click", x: 1, y: 1 }, { ...confirm, sessionId: "../escape" },
  ]) expect((await send(body)).status).toBe(400);
  expect((await send({ ...confirm, sessionId: "different" })).status).toBe(409);
  expect((await send(confirm, undefined, "GET")).status).toBe(403);
  expect((await send(confirm, undefined, "POST", "?other=1")).status).toBe(403);
  expect(open).not.toHaveBeenCalled();
  expect(view).not.toHaveBeenCalled();
});

it("会话、请求、模型和工作区任一绑定变化都使旧画面作废", async () => {
  for (const [field, value] of [
    ["instanceId", "custom"], ["sessionId", "new"], ["model", "other"], ["workspace", "/other"],
    ["workspaceId", "new"], ["hostId", "next"], ["requestId", "second"], ["engine", "codex"], ["phase", "submitted"],
  ]) {
    const { row, send, start, open } = fixture();
    const req = await start();
    Object.assign(row, { [field!]: value });
    expect((await send(req)).status).toBe(409);
    expect(open).not.toHaveBeenCalled();
  }
});

it("已撤销或失效的设备不得收到正在生成的图像，回收查看环境", async () => {
  for (const why of ["grant", "device", "revision", "request", "time", "process"]) {
    const { settings, frame, grant, host, row, paired, send, start, close } = fixture();
    const request = await start();
    frame.mockImplementationOnce(async () => {
      if (why === "grant") grant.abort();
      if (why === "device") host.revoke(paired.session.id);
      if (why === "revision") settings.revision = "expired";
      if (why === "request") row.requestId = "new";
      if (why === "time") settings.now += 301_000;
      if (why === "process") settings.login += "changed";
      return Buffer.from("旧画面");
    });
    const response = await send(request);
    expect(response.status).toBe(409);
    expect(response.bytes).toBeUndefined();
    expect(close).toHaveBeenCalledTimes(1);
  }
});

it("隐藏和断网自动退出临时查看，超时及超频请求均无法复用", async () => {
  vi.useFakeTimers();
  const { start, send, close } = fixture();
  const request = await start();
  expect((await send(request)).status).toBe(200);
  expect((await send(request)).status).toBe(429);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(close).toHaveBeenCalledTimes(1);
  expect((await send(request)).status).toBe(409);
});

it("服务可禁用查看，启动失败不暴露内部链接或凭据", async () => {
  const { start, send, open, confirm } = fixture();
  open.mockRejectedValueOnce(new Error(testLogin));
  const response = await send(await start());
  expect(response.status).toBe(409);
  expect(JSON.stringify(response.body)).not.toMatch(/token|127\.0\.0\.1/);
  vi.stubEnv("DEEPSEEK_BOT_DSH_PREVIEW", "0");
  expect((await send(confirm)).status).toBe(409);
});

it("宿主内登录和浏览器出口只接受当前回环端口，外网和相邻服务不进入解析", async () => {
  const login = loginEndpoint(testLogin);
  for (const value of [
    "https://host.invalid/?token=bad", "http://127.0.0.1:1888/", "http://user@127.0.0.1:1888/?token=bad",
    testLogin + "&path=other", testLogin + "#redirect", testLogin.replace("/?", "/elsewhere?"),
  ]) expect(() => loginEndpoint(value)).toThrow();
  const gate = viewGate(Number(login.port));
  const own = { host: login.hostname, port: Number(login.port) };
  expect(gate.refuseName!(own)).toBeNull();
  expect(gate.refuseName!({ ...own, port: 17002 })).toBeTruthy();
  expect(gate.refuseName!({ ...own, host: "localhost" })).toBeTruthy();
  expect(gate.refuseName!({ ...own, host: "example.invalid" })).toBeTruthy();
  expect(await gate.resolve!("example.invalid")).toEqual([]);
  expect(await gate.decide(own, await gate.resolve!(own.host))).toBeNull();
  expect(await gate.decide(own, [{ address: "127.0.0.2", family: 4 }])).toBeTruthy();
});
