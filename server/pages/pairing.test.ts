import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { WireBot } from "../../shared/wire.ts";
import { json, readBody } from "../harness/http.ts";
import { resolveRequestAuth } from "../request-auth.ts";
import { createEventFeed, type EventWriter } from "../routes/event-feed.ts";
import { dispatchRoutes } from "../routes/pass.ts";
import { createUpgrades } from "../routes/upgrades.ts";
import { SessionRegistry } from "../sessions.ts";
import { WorkSettings } from "../work/preferences.ts";
import { createPagesPairing } from "./pairing.ts";

const origin = "https://pages.example.test";
const serverOrigin = "https://personal.example.test";
const host = new URL(serverOrigin).host;
const selected = { botId: "engineer", threadId: "approved" };
const work = "/api/work/bots/engineer/threads/approved";
const bot: WireBot = {
  id: selected.botId, threadId: "private", mainThreadId: "private",
  name: "工程师", title: "工程师", color: "blue", description: "", notifications: false, unread: false,
  soul: "不可见", cwd: "不可见", createdAt: 11, avatarUrl: null, modelSelection: { instanceId: "personal", model: "不可见" },
  tasks: [
    { threadId: "private", title: "不可见", createdAt: 2 },
    { threadId: selected.threadId, title: "验收", createdAt: 1, modelSelection: { instanceId: "official", model: "当前模型" } },
  ],
};
const env = { DEEPSEEK_BOT_SERVER_ORIGIN: serverOrigin, DEEPSEEK_BOT_PAGES_ORIGIN: origin };
const ownerHeaders = (token: string) => ({ origin: serverOrigin, authorization: "Bearer " + token });
const deviceHeaders = (token: string) => ({ origin, authorization: "Bearer " + token });
let dir: string, workspace: string, now: number, owner: string;
let sessions: SessionRegistry, settings: WorkSettings, pairing: ReturnType<typeof createPagesPairing>;
let app: ReturnType<typeof createServer>, port: number;
const streams = new Map<string, EventWriter>();

const file = () => join(dir, "sessions.json");
function open() {
  sessions = new SessionRegistry({ file: file(), now: () => now });
  sessions.onSessionRevoked(id => streams.get(id)?.close());
  pairing = createPagesPairing({
    env, sessions, settings, enabled: true, cursor: () => "abc:4",
    canEdit: (_auth, id, thread) => id === selected.botId && thread === selected.threadId,
    bot: (id, thread) => id === selected.botId && thread === selected.threadId ? bot : undefined,
    messagePage: () => ({ messages: [], activeLeafId: null }),
    queues: () => ({ private: ["不可见"], approved: ["当前任务"] }),
  });
}

beforeEach(async () => {
  now = 1_790_000_000_000;
  dir = mkdtempSync(join(tmpdir(), "pages-test-"));
  workspace = join(dir, "project");
  mkdirSync(workspace);
  settings = new WorkSettings(join(dir, "data"));
  open();
  owner = sessions.issue({ label: "管理员", scopes: ["admin", "client"] }).token;
  const feed = createEventFeed(createUpgrades(), 60_000, id => sessions.isLive(id));
  app = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, serverOrigin);
      const path = url.pathname;
      const method = req.method!;
      const pages = await pairing.before(req, res, url);
      if (pages === "handled") return;
      const gate = pages ?? resolveRequestAuth(req, {
        sessions, cookieName: "test", streamPath: "/api/events", url, loopbackTrust: "service",
      });
      if (!gate.auth) return json(res, gate.status, { error: "登录无效" });
      const auth = gate.auth;
      if (await dispatchRoutes([pairing.route], { req, res, auth, url, path, method, readBody, json })) return;
      if (auth.kind !== "session") return json(res, 403, {});
      if (path === "/api/events") {
        const session = auth.session;
        return feed(req, res, auth, stream => {
          streams.set(session.id, stream);
          for (const item of [
            { kind: "message", threadId: "private", message: { text: "不可见" } },
            { kind: "runtime", event: { threadId: "private", text: "不可见" } },
            { kind: "runtime", event: { threadId: "approved", raw: "不可见", text: "流式回复" } },
            { kind: "config", name: "不可见" },
            { kind: "bot", bot },
            { kind: "bot.queued", queues: { private: ["不可见"], approved: ["当前任务"] } },
          ]) {
            const value = pairing.frame(session, JSON.stringify(item));
            if (value) stream.send(item.kind, value);
          }
        }, () => { streams.delete(session.id); });
      }
      if (path === "/api/instances") return json(res, 200, { instances: [
        { instanceId: "personal", displayName: "不可见" },
        { instanceId: "official", driverKind: "deepseek", models: { options: [{ id: "额外模型", label: "不可见" }] }, key: "不可见" },
      ] });
      if (path === "/api/config") return json(res, 200, { profile: { email: "不可见" }, deepseek: { configured: true, key: "不可见" } });
      if (path === work) return json(res, 200, { workspace, confirmed: true });
      if (method === "POST") await readBody(req);
      return json(res, 200, {
        scopes: auth.scopes, allowed: pairing.allowed(auth), active: pairing.canEdit(auth, "engineer", "approved"),
        other: pairing.canEdit(auth, "engineer", "private"),
      });
    } catch (cause) {
      json(res, (cause as { status?: number }).status ?? 500, { error: "请求未通过" });
    }
  });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  port = (app.address() as AddressInfo).port;
});
afterEach(async () => {
  for (const stream of streams.values()) stream.close();
  streams.clear();
  app.closeAllConnections();
  await new Promise<void>(resolve => app.close(() => resolve()));
  sessions.close();
  settings.close();
  rmSync(dir, { recursive: true, force: true });
});

// 夹具在独立回环端口模拟 HTTPS 代理完成解密之后收到的请求。完整 TLS 链在容器及浏览器验收。
type Headers = Record<string, string>;
function send(path: string, headers: Headers = {}, data?: unknown, method = data ? "POST" : "GET") {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: Record<string, any> }>((resolve, reject) => {
    const call = request({ port, host: "127.0.0.1", path, method, headers: {
      host, "x-forwarded-proto": "https", "content-type": "application/json", ...headers,
    } }, res => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", value => { raw += value; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode!, headers: res.headers, body: raw ? JSON.parse(raw) : {} }); }
        catch (error) { reject(error); }
      });
      res.on("error", reject);
    });
    call.on("error", reject);
    call.end(data && JSON.stringify(data));
  });
}

function confirmWorkspace() {
  settings.save(selected.botId, selected.threadId, { mode: "work", engine: "dsh", confirmed: true, workspace });
}

async function code(view = false) {
  confirmWorkspace();
  const issued = await send("/api/pages/codes", ownerHeaders(owner), { ...selected, view });
  expect(issued.status).toBe(200);
  expect(issued.body.expiresAt - now).toBe(120_000);
  expect("credential" in issued.body).toBe(false);
  return issued.body.code as string;
}

const exchange = (code: string, headers: Headers = { origin }) =>
  send("/api/pages/exchange", headers, { code, label: "浏览器" });
async function pair(view = false) {
  const result = await exchange(await code(view));
  expect(result.status).toBe(200);
  expect(result.headers["access-control-allow-origin"]).toBe(origin);
  expect(result.headers["set-cookie"]).toBeUndefined();
  expect(result.body.view).toBe(view);
  return result.body as { token: string; id: string };
}

it("仅限已登录的服务管理员签发，未确认目录或请求带额外参数时拒绝", async () => {
  expect((await send("/api/pages/codes", ownerHeaders(owner), selected)).status).toBe(409);
  confirmWorkspace();
  const regular = sessions.issue({ label: "普通设备", scopes: ["client"] }).token;
  expect((await send("/api/pages/codes", ownerHeaders(regular), selected)).status).toBe(403);
  expect((await send("/api/pages/codes", ownerHeaders(owner), { ...selected, scopes: ["admin"] })).status).toBe(400);
  expect((await send("/api/pages/codes", ownerHeaders(owner), { ...selected, threadId: "private" })).status).toBe(403);
  expect((await send("/api/pages/devices", ownerHeaders(owner))).body.enabled).toBe(true);
});

it("不允许非 HTTPS、其他站点、混用 Cookie、或不受信的预检头", async () => {
  const issued = await code();
  for (const headers of [
    { origin: "https://unrelated.example.test" }, { origin, host: "invalid.test" }, { origin, "x-forwarded-proto": "http" },
    { origin, cookie: "example=test" }, { origin: "null" }, {},
  ] as Headers[]) {
    const result = await exchange(issued, headers);
    expect(result.status).toBe(403);
    expect(result.headers["access-control-allow-origin"]).toBeUndefined();
  }
  const options = { origin, "access-control-request-method": "GET", "access-control-request-headers": "Authorization, Content-Type" };
  const allowed = await send("/api/events", options, undefined, "OPTIONS");
  expect(allowed.status).toBe(204);
  expect(allowed.headers["access-control-allow-origin"]).toBe(origin);
  expect(allowed.headers["access-control-allow-credentials"]).toBeUndefined();
  expect((await send("/api/events", { ...options, "access-control-request-headers": "X-Host" }, undefined, "OPTIONS")).status).toBe(403);
  expect((await exchange(issued)).status).toBe(200);
});

it("短码两分钟过期，网页配对与原生配对彼此隔离，同码并发只能换到一个设备", async () => {
  const expired = await code();
  now += 120_001;
  expect((await exchange(expired)).status).toBe(401);
  const other = sessions.openPairing();
  expect((await exchange(other.code)).status).toBe(401);
  expect(sessions.exchange({ code: other.code, label: "本机", source: "127.0.0.1" }).ok).toBe(true);
  const current = await code();
  expect(sessions.exchange({ code: current, label: "其他", source: "10.0.0.9" }).ok).toBe(false);
  expect((await Promise.all([exchange(current), exchange(current.replaceAll("-", ""))])).map(r => r.status).sort()).toEqual([200, 401]);
});

it("网页设备跨重启保持受限，不能改配置、换线程、取得流票据或冒充普通设备", async () => {
  const { token, id } = await pair();
  expect(readFileSync(file(), "utf8").includes(token)).toBe(false);
  expect(sessions.authenticate(token)).toBeNull();
  expect(sessions.bearerDigests(new Set([id]))).toEqual([]);
  expect(sessions.redeemStreamTicket(sessions.issueStreamTicket(id).ticket)).toBeNull();
  sessions.close();
  open();
  const headers = deviceHeaders(token);
  expect((await send("/api/pages/session", headers)).body.id).toBe(id);
  expect((await send("/api/auth/session", headers)).body).toEqual({ scopes: ["client"], allowed: true, active: true, other: false });
  expect((await send("/api/auth/session", ownerHeaders(token))).status).toBe(401);
  expect((await send("/api/events?ticket=denied", headers)).status).toBe(400);
  for (const path of ["/api/threads/private/messages", "/api/threads/other/messages", "/api/auth/sessions",
    "/api/work/bots/engineer/threads/private", work + "/view", "/api/pages/devices"]) {
    expect((await send(path, headers)).status).toBe(403);
  }
  expect((await send("/api/config", headers, {}, "PATCH")).status).toBe(403);
  expect((await send(work + "/preview", headers, {})).status).toBe(403);
  expect((await send("/api/bots/engineer/messages", headers, { text: "继续", threadId: "private", sendId: "0000000000000000" })).status).toBe(403);
  expect((await send("/api/bots/engineer/messages", headers, { text: "继续", threadId: "approved", sendId: "0000000000000000" })).status).toBe(200);
  expect((await send("/api/bots/engineer/messages", headers, { text: "继续", threadId: "approved", sendId: "0000000000000000", model: "其他" })).status).toBe(403);
  expect((await send("/api/threads/approved/respond", headers, { requestId: "设置", behavior: "allow" })).status).toBe(403);
  const approval = { requestId: "work-" + "a".repeat(32), behavior: "allow" };
  expect((await send("/api/threads/approved/respond", headers, approval)).status).toBe(200);
  expect((await send("/api/threads/approved/respond", headers, { ...approval, always: true })).status).toBe(403);
});

it("首屏只返回配对线程，隐藏其他配置、队列、用户目录、模型、工作区路径", async () => {
  const { token } = await pair(true);
  const headers = deviceHeaders(token);
  const snapshot = await send("/api/bots?messages=200&tail=20", headers);
  expect(snapshot.body.bots).toHaveLength(1);
  expect(snapshot.body.bots[0].tasks).toHaveLength(1);
  expect(snapshot.body.bots[0].threadId).toBe(selected.threadId);
  expect(snapshot.body.botQueuedMessages).toEqual({ approved: ["当前任务"] });
  const instances = (await send("/api/instances", headers)).body;
  expect(instances.instances).toHaveLength(1);
  expect(instances.instances[0].readOnly).toBe(true);
  expect((await send(work, headers)).body.workspace).toBe("project");
  const config = (await send("/api/config", headers)).body;
  expect(config).toMatchObject({
    box: { configured: false }, localVm: { maxInstances: 0 }, rooms: { turnTimeoutMinutes: 10 },
    onboarding: { completedAt: new Date(now).toISOString(), reelSeen: true },
    deepseek: { configured: true }, language: "zh-CN",
  });
  expect(JSON.stringify([snapshot.body, instances, config])).not.toContain("不可见");
  expect((await send(work + "/preview", headers, { action: "open" })).status).toBe(200);
});

it("配对中撤换目录、授权变化或主动断开都会拒绝旧设备", async () => {
  const old = await code();
  confirmWorkspace();
  expect((await exchange(old)).status).toBe(401);
  const first = await pair();
  renameSync(workspace, workspace + "-old");
  mkdirSync(workspace);
  expect((await send("/api/pages/session", deviceHeaders(first.token))).status).toBe(401);
  const second = await pair();
  expect((await send("/api/pages/session", deviceHeaders(second.token), undefined, "DELETE")).status).toBe(200);
  expect((await send("/api/pages/session", deviceHeaders(second.token))).status).toBe(401);
});

it("通过原版事件流投递单会话实时帧，撤销后立即关闭并拒绝旧设备", async () => {
  const { id, token } = await pair();
  const headers = deviceHeaders(token);
  const stream = request({ host: "127.0.0.1", port, path: "/api/events", headers: { host, "x-forwarded-proto": "https", ...headers } });
  const started = once(stream, "response");
  stream.end();
  const [response] = await started;
  expect(response.statusCode).toBe(200);
  let data = "";
  response.setEncoding("utf8");
  response.on("data", (value: string) => { data += value; });
  await expect.poll(() => data).toContain("流式回复");
  await expect.poll(() => data).toContain("当前任务");
  expect(data).not.toContain("不可见");
  const closed = once(response, "close");
  const listing = await send("/api/pages/devices", ownerHeaders(owner));
  expect(listing.body.devices[0].id).toBe(id);
  expect(JSON.stringify(listing.body).includes(token)).toBe(false);
  expect((await send("/api/pages/devices/" + id, ownerHeaders(owner), undefined, "DELETE")).status).toBe(200);
  await closed;
  const refused = await send("/api/pages/session", headers);
  expect(refused.status).toBe(401);
  expect(refused.headers["access-control-allow-origin"]).toBe(origin);
  expect((await send("/api/pages/devices", ownerHeaders(owner))).body.devices).toEqual([]);
});
