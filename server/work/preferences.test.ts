import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWorkRoutes } from "../routes/work.ts";
import { deepSeekRevision } from "../routes/deepseek-balance.ts";
import { WorkSettings } from "./preferences.ts";
import type { WorkSession } from "./sessions.ts";
import { createWorkModels } from "./model-target.ts";

let root: string, workspace: string, settings: WorkSettings;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "work-"));
  workspace = join(root, "project");
  mkdirSync(workspace);
  settings = new WorkSettings(join(root, "data"));
});
afterEach(() => {
  settings.close();
  deepSeekRevision();
  rmSync(root, { recursive: true, force: true });
});

const prefs = () => ({ mode: "work", engine: "dsh", workspace, confirmed: true }) as const;
it("每个 Bot 和线程独立确认，重开仅复用已授权的真实目录", () => {
  expect(() => settings.select("A", "T", "/work 写文件")).toThrow("确认");
  expect(() => settings.save("A", "T", { ...prefs(), confirmed: false })).toThrow("确认");
  expect(() => settings.save("A", "T", { ...prefs(), workspace: root })).toThrow("不可用");
  settings.save("A", "T", prefs());
  settings.close();
  settings = new WorkSettings(join(root, "data"));
  expect(settings.select("A", "T", " /dsh 写文件")).toMatchObject({ text: "写文件", workspace });
  expect(settings.select("A", "T2", "写文件")).toBeUndefined();
  expect(settings.select("B", "T", "写文件")).toBeUndefined();
  renameSync(workspace, workspace + "-old");
  mkdirSync(workspace);
  expect(settings.read("A", "T", workspace).confirmed).toBe(false);
  expect(() => settings.select("A", "T", "继续")).toThrow("确认");
});
it("自动选择按输入和角色判定，目录和模式变更撤销旧授权", () => {
  settings.save("A", "T", { ...prefs(), mode: "auto" });
  const previous = settings.signal(settings.revision("A", "T")!);
  expect(settings.select("A", "T", "你好")).toBeUndefined();
  expect(settings.select("A", "T", "你好", "工程师")?.engine).toBe("dsh");
  expect(settings.select("A", "T", "帮忙修改代码")?.engine).toBe("dsh");
  settings.save("A", "T", { ...prefs(), engine: "claude" });
  expect(previous.aborted).toBe(true);
  const current = settings.signal(settings.revision("A", "T")!);
  expect(() => settings.select("A", "T", "/dsh 写入")).toThrow("确认");
  settings.forget("A");
  expect(current.aborted).toBe(true);
  expect(settings.read("A", "T", workspace).mode).toBe("chat");
});

const address = { botId: "A", threadId: "T", turnId: "turn" };
it("沿用当前模型和请求头，切换渠道密钥后旧网关失效，误填官方密钥时阻断", () => {
  let key = "official-credential";
  const config = { url: "https://fixture.invalid/v1", key: "other-credential", customHeaders: {
    enabled: true, headers: [{ name: "X-Task", value: "{threadId}", secret: false, required: true }],
  }};
  const models = createWorkModels({ officialKey: () => key, instances: () => ({ other: { driver: "openai-compat", config } }) });
  const official = { instanceId: "deepseekOfficial", model: "deepseek-flash", webSearch: true };
  const custom = { instanceId: "other", model: "my-model" };
  const first = models.target(official, address, () => true);
  const second = models.target(custom, address, () => true);
  expect(first).toMatchObject({ key, model: official.model, search: true });
  expect(second).toMatchObject({ url: config.url, key: config.key, model: custom.model });
  expect(Object.values(second.headers!)).toEqual(["T"]);
  expect(models.revision(custom)).not.toContain("credential");
  config.key = "other-credential-b";
  expect(second.active?.()).toBe(false);
  expect(first.active?.()).toBe(true);
  key = "official-next";
  expect(first.active?.()).toBe(false);
  expect(first.signal?.aborted).toBe(true);
  config.key = key;
  expect(() => models.target(custom, address, () => true)).toThrow("选择");
});

function fixture() {
  const token = "x".repeat(43);
  const state = { admin: true, installed: true, busy: false, live: true, desktop: false };
  const row: WorkSession = { ...address, workspace, engine: "dsh", model: "my-model", instanceId: "official", sessionId: "sess",
    hostId: "host", workspaceId: "space", seq: 1, replySeq: 1, requestId: "private", phase: "completed" };
  const view = vi.fn(async () => "http://127.0.0.1:4012/?token=private");
  const install = vi.fn(async () => { throw new Error("private-error"); });
  const handle = createWorkRoutes({
    settings, view, install, viewToken: () => token, host: () => "本机", allowed: () => state.admin,
    canEdit: (_, bot, thread) => state.live && bot === "A" && thread === "T", busy: () => state.busy,
    current: () => row, proposed: () => workspace,
    engineStatus: id => ({ id, version: "1.2.3", installed: state.installed, installing: false }),
  });
  async function call(method: string, tail = "", body?: unknown, header?: string) {
    const path = "/api/work/" + (tail.startsWith("engines") ? tail : "bots/A/threads/T" + tail);
    const json = vi.fn(), setHeader = vi.fn();
    await handle({
      method, path, auth: { kind: "loopback", scopes: ["admin"], ...(state.desktop && { desktopMain: true as const }) },
      req: { headers: { host: "127.0.0.1", "x-deepseek-work-view": header } } as unknown as IncomingMessage,
      res: { setHeader } as unknown as ServerResponse,
      url: new URL(path, "http://127.0.0.1"), json, readBody: vi.fn(async () => body),
    });
    expect(setHeader).toHaveBeenCalledWith("cache-control", "private, no-store");
    return { status: json.mock.calls[0]?.[1], body: json.mock.calls[0]?.[2] };
  }
  return { call, state, view, install, token };
}

it("仅列出三款引擎，拒绝任意安装名称和无权限操作，失败也不回显命令行", async () => {
  const { call, state, install } = fixture();
  const result = await call("GET", "engines");
  expect(result.body.engines.map((item: { id: string }) => item.id)).toEqual(["dsh", "codex", "claude"]);
  expect((await call("POST", "engines/other/install")).status).toBe(404);
  expect(install).not.toHaveBeenCalled();
  expect(JSON.stringify(await call("POST", "engines/codex/install"))).not.toContain("private");
  state.admin = false;
  expect((await call("GET")).status).toBe(403);
  expect((await call("POST", "engines/dsh/install")).status).toBe(403);
  expect(install).toHaveBeenCalledOnce();
});
it("保存工作模式需要引擎安装、工作区确认和空闲线程", async () => {
  const { call, state } = fixture();
  expect((await call("GET")).body).toMatchObject({ confirmed: false, mode: "chat" });
  expect((await call("PATCH", "", { ...prefs(), key: "bad" })).status).toBe(400);
  state.installed = false;
  expect((await call("PATCH", "", prefs())).status).toBe(409);
  state.installed = true;
  state.busy = true;
  expect((await call("PATCH", "", prefs())).status).toBe(409);
  state.busy = false;
  const saved = await call("PATCH", "", prefs());
  expect(saved.status).toBe(200);
  expect(saved.body.current.sessionId).toBe("sess");
  expect(JSON.stringify(saved.body)).not.toContain("private");
});
it("只有带专用授权的桌面主进程能为匹配的工作区换取查看地址", async () => {
  const { call, state, view, token } = fixture();
  await call("PATCH", "", prefs());
  expect((await call("POST", "/view", {}, token)).status).toBe(404);
  state.desktop = true;
  expect((await call("POST", "/view", {}, "z".repeat(43))).status).toBe(404);
  expect(view).not.toHaveBeenCalled();
  expect((await call("POST", "/view", {}, token)).body.sessionId).toBe("sess");
  state.live = false;
  expect((await call("POST", "/view", {}, token)).status).toBe(404);
  expect(view).toHaveBeenCalledOnce();
});

it("4 至 128 项分工只授权一次，读取不消费，普通聊天、切换引擎或错误会话不得领取", () => {
  const delegation = { count: 128, concurrency: 6 };
  for (const bad of [{ count: 3 }, { count: 129 }, { count: 6.1 }, { concurrency: 0 }, { concurrency: 129 }]) {
    expect(() => settings.save("A", "T", { ...prefs(), delegation: { ...delegation, ...bad } })).toThrow();
  }
  expect(() => settings.save("A", "T", { ...prefs(), engine: "codex", delegation })).toThrow();
  expect(() => settings.save("A", "T", { ...prefs(), mode: "auto", delegation })).toThrow();
  settings.save("A", "T", { ...prefs(), delegation });
  const grant = settings.revision("A", "T")!;
  expect(() => settings.claimDelegation("A", "T2", grant)).toThrow();
  expect(settings.read("A", "T", workspace).delegation).toEqual(delegation);
  settings.close();
  settings = new WorkSettings(join(root, "data"));
  expect(settings.claimDelegation("A", "T", grant)).toEqual(delegation);
  expect(settings.claimDelegation("A", "T", grant)).toBeUndefined();
  expect(settings.read("A", "T", workspace).delegation).toBeUndefined();
  expect(settings.revision("A", "T")).toBe(grant);
  settings.save("A", "T", { ...prefs(), delegation });
  settings.save("A", "T", prefs());
  expect(settings.read("A", "T", workspace).delegation).toBeUndefined();
});
