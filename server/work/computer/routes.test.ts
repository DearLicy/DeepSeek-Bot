import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RequestAuth } from "../../request-auth.ts";
import { MANAGED_PACKAGES } from "../../engine-versions.ts";
import { createWorkComputer, helperAvailable } from "./index.ts";
import { createWorkComputerRoutes } from "./routes.ts";

let root: string;
const controls: ReturnType<typeof createWorkComputer>[] = [];
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "dsh-permission-")); });
afterEach(async () => {
  await Promise.all(controls.splice(0).map(control => control.close()));
  rmSync(root, { recursive: true, force: true });
});

it("按锁定版本和目标架构检查真实辅助程序文件，不接受空包和非法目录", async () => {
  const manifest = (name: string) => writeFileSync(join(root, "package.json"), JSON.stringify({ name, version: MANAGED_PACKAGES.dsh.version }));
  const windows = join(root, "native", "bin", "win-x64");
  const path = join(windows, "dsh-cua-windows.exe");
  manifest("@deepseek-ai/dsh-cua-windows");
  mkdirSync(windows, { recursive: true });
  writeFileSync(path, "");
  expect(await helperAvailable(root, "windows", "x64")).toBe(false);
  writeFileSync(path, "fixture");
  expect(await helperAvailable(root, "windows", "x64")).toBe(true);
  expect(await helperAvailable(root, "windows", "arm64")).toBe(false);
  expect(await helperAvailable(root, "other", "x64")).toBe(false);
  const bundle = "0".repeat(64);
  const darwin = join(root, "native", "bin", "darwin-arm64");
  const app = join(darwin, bundle, "DSH Computer Use.app", "Contents", "MacOS");
  mkdirSync(app, { recursive: true });
  manifest("@deepseek-ai/dsh-cua-macos");
  writeFileSync(join(darwin, "current.json"), JSON.stringify({ bundle: "../" }));
  expect(await helperAvailable(root, "macos", "arm64")).toBe(false);
  writeFileSync(join(darwin, "current.json"), JSON.stringify({ bundle }));
  writeFileSync(join(app, "dsh-cua-native"), "fixture", { mode: 0o700 });
  expect(await helperAvailable(root, "macos", "arm64")).toBe(true);
});

async function fixture() {
  const workspaceId = randomUUID();
  const sessionId = randomUUID();
  const current = {
    sessionId, workspaceId, workspace: root, engine: "dsh" as const, botId: "bot", threadId: "thread",
    hostId: "host", turnId: "turn", instanceId: "instance", model: "model", requestId: "request", phase: "completed" as const,
    seq: 1, replySeq: 1,
  };
  let enabled = false;
  const child = Object.assign(new EventEmitter(), {
    connected: true,
    send: vi.fn(({ request, topic, input }) => {
      if (input.action === "enable") enabled = true;
      else if (input.action === "disable") enabled = false;
      child.emit("message", { topic, request, state: {
        enabled, ready: enabled, phase: enabled ? "observe" : "idle", applications: [], inputText: "private",
      } });
    }),
  });
  const control = createWorkComputer({ home: root, dshBin: join(root, "bin") }, async () => ({ platform: "windows", helper: true }));
  controls.push(control);
  await control.patch();
  await control.attach(child as unknown as ChildProcess, workspaceId, root, new Set([sessionId]));
  expect(child.send).toHaveBeenCalledWith(expect.objectContaining({ input: expect.objectContaining({ action: "status" }) }), expect.any(Function));
  child.send.mockClear();
  const active = { revision: "grant", allowed: true };
  const route = createWorkComputerRoutes({
    allowed: () => active.allowed,
    canEdit: (_, bot, thread) => bot === "bot" && thread === "thread",
    current: () => current,
    settings: {
      revision: () => active.revision,
      read: () => ({ confirmed: true, mode: "work", engine: "dsh", workspace: root }),
    },
  });
  async function call(body?: object, auth: RequestAuth = { kind: "loopback", desktopViewer: true, scopes: ["admin"] }) {
    const path = "/api/work/bots/bot/threads/thread/computer";
    const json = vi.fn();
    await route({
      path, method: body ? "POST" : "GET", auth, url: new URL(path + "?sessionId=" + sessionId, "http://localhost"),
      req: {} as IncomingMessage, res: { setHeader: vi.fn() } as unknown as ServerResponse, json,
      readBody: vi.fn(async () => ({ sessionId, ...body })),
    });
    return { status: json.mock.calls[0]?.[1], body: json.mock.calls[0]?.[2] };
  }
  return { child, call, active };
}

it("授权只认本地桌面和已确认的同一会话，拒绝原始输入及任意命令", async () => {
  const { call, child, active } = await fixture();
  expect((await call(undefined, { kind: "loopback", scopes: ["admin"] })).status).toBe(403);
  expect((await call({ action: "enable", sessionId: "wrong" })).status).toBe(409);
  expect((await call({ action: "enable", command: "unexpected" })).status).toBe(400);
  expect((await call({ action: "dispatch" })).status).toBe(400);
  expect(child.send).not.toHaveBeenCalled();
  expect(JSON.stringify(await call())).not.toContain("private");
  active.allowed = false;
  expect((await call({ action: "enable" })).status).toBe(403);
});
it("任一时刻只有一个 DSH 配置持有本机桌面，停用或子进程关闭后移交", async () => {
  const first = await fixture(), second = await fixture();
  const enable = { action: "enable" };
  const [a, b] = await Promise.all([first.call(enable), second.call(enable)]);
  expect(a).toMatchObject({ status: 200, body: { enabled: true } });
  expect(b.status).toBe(409);
  expect((await second.call()).body.busy).toBe(true);
  expect((await first.call({ action: "disable" })).body.enabled).toBe(false);
  expect((await second.call(enable)).body.enabled).toBe(true);
  second.child.emit("disconnect");
  expect((await first.call(enable)).body.enabled).toBe(true);
  expect((await second.call()).status).toBe(409);
});

it("未挂载权限插件或返回残留授权时拒绝打开工作区，其他平台无需权限插件", async () => {
  const child = Object.assign(new EventEmitter(), {
    connected: true, send: vi.fn(({ request, topic }) => {
      child.emit("message", { topic, request, state: { enabled: true, ready: true, phase: "operate", applications: [] } });
    }),
  });
  for (const platform of ["macos", "windows", "other"] as const) {
    const control = createWorkComputer({ home: root, dshBin: join(root, "bin") }, async () => ({ platform, helper: true }));
    controls.push(control);
    await control.patch();
    child.connected = platform !== "macos";
    const connecting = control.attach(child as unknown as ChildProcess, randomUUID(), root, new Set());
    if (platform === "other") await expect(connecting).resolves.toBeUndefined();
    else await expect(connecting).rejects.toThrow("授权状态");
  }
  expect(child.send).toHaveBeenCalledTimes(1);
});
