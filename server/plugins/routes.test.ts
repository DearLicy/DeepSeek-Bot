import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { PASS } from "../routes/pass.ts";
import { createPluginRoutes, publicPluginRequest } from "./routes.ts";

const target = "/api/plugins/bots/team_bot/threads/t-1";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "bot-plugin-routes-"));
  dirs.push(dataDir);
  const cfg = { allowed: true, folder: join(dataDir, "work"), owner: "first" };
  mkdirSync(cfg.folder);
  const route = createPluginRoutes({
    dataDir, platform: "desktop", allowed: () => cfg.allowed,
    workspace: () => cfg.folder,
    canEdit: (_auth, botId, threadId) => botId === "team_bot" && threadId === "t-1",
  });
  async function call(method: string, body?: unknown, path = target) {
    const json = vi.fn(), setHeader = vi.fn();
    const readBody = vi.fn(async () => { if (body instanceof Error) throw body; return body; });
    const out = await route({
      req: {} as IncomingMessage, res: { setHeader } as unknown as ServerResponse,
      url: new URL(path, "http://127.0.0.1"), auth: { kind: "loopback", scopes: ["admin"], companionDevice: cfg.owner },
      method, path, json, readBody,
    });
    return { out, status: json.mock.calls[0]?.[1], body: json.mock.calls[0]?.[2], setHeader, readBody };
  }
  return { cfg, call };
}

it("只接收管理员已授权助手和会话的请求，拒绝请求前不读取正文", async () => {
  const { cfg, call } = fixture();
  expect((await call("GET", undefined, "/api/plugins/native")).out).toBe(PASS);
  expect((await call("DELETE")).status).toBe(405);
  expect((await call("GET", undefined, target.replace("team_bot", "different"))).status).toBe(403);
  expect((await call("GET", undefined, target.replace("t-1", "t-2"))).status).toBe(403);
  cfg.allowed = false;
  const forbidden = await call("POST", {});
  expect(forbidden.status).toBe(403);
  expect(forbidden.setHeader).toHaveBeenCalledWith("cache-control", "private, no-store");
  expect(forbidden.readBody).not.toHaveBeenCalled();
});

it("工作区来源仅可由宿主指定，变更目录、换设备或重复确认时拒绝提交", async () => {
  const { cfg, call } = fixture();
  const initial = await call("GET");
  expect(initial.body).toMatchObject({ host: "desktop", revision: 0, workspace: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(JSON.stringify(initial.body)).not.toContain(cfg.folder);
  const action = { type: "install", id: "bot-review", workspace: true };
  expect((await call("POST", { revision: 0, action: { ...action, folder: cfg.folder } })).status).toBe(400);
  const preview = await call("POST", { revision: 0, action });
  expect(preview).toMatchObject({ status: 200, body: { snapshot: { installed: [] }, preview: { permissions: ["work"] } } });
  const confirm = { revision: 0, action: { type: "confirm", token: preview.body.preview.token } };
  const original = cfg.folder;
  cfg.folder = join(original, "nested");
  mkdirSync(cfg.folder);
  expect((await call("POST", confirm)).status).toBe(409);
  cfg.folder = original;
  cfg.owner = "second";
  expect((await call("POST", confirm)).status).toBe(409);
  cfg.owner = "first";
  expect(await call("POST", confirm)).toMatchObject({ status: 200, body: { snapshot: { revision: 1, available: [action.id] } } });
  expect((await call("POST", confirm)).status).toBe(409);
});

it("拒绝超限和损坏的请求，不回显底层异常", async () => {
  const { call } = fixture();
  const error = new Error("内部异常信息");
  const invalid = await call("POST", error);
  expect(invalid.status).toBe(400);
  expect(invalid.body.error).not.toContain(error.message);
  expect((await call("POST", Object.assign(error, { status: 413 }))).status).toBe(413);
});

it("服务器目录请求拒绝明文协议、附带凭据和本地地址", async () => {
  await expect(publicPluginRequest("http://example.org/index.json")).rejects.toMatchObject({ status: 400 });
  await expect(publicPluginRequest("https://user@example.org/index.json")).rejects.toMatchObject({ status: 400 });
  await expect(publicPluginRequest("https://127.0.0.1/index.json")).rejects.toMatchObject({ status: 502 });
});
