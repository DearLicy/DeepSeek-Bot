import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MemoryScope, ScopeChange } from "../../../shared/memory-scopes.ts";
import { hashMemoryText } from "../../memory-store.ts";
import { PASS } from "../../routes/pass.ts";
import { pinTarget, routeRequest } from "../gateway/target.ts";
import { WorkSettings } from "../preferences.ts";
import { attachWorkNotes } from "./attach.ts";
import { ScopedMemory, type MemorySource } from "./notes.ts";
import { createMemoryScopes } from "./routes.ts";

const at = { botId: "A", threadId: "T1" };
const otherBot = { botId: "B", threadId: "T2" };
const files = new Map<string, string>();
let root: string, space: string, notes: ScopedMemory, source: MemorySource;
let room: { id: string; name: string; memberIds: string[]; createdAt: number };
let enabled: boolean;
function note(scope: MemoryScope, location = at) {
  return notes.snapshot(location).scopes.find(item => item.scope === scope)!;
}
function change(scope: MemoryScope, value: ScopeChange, location = at) {
  return notes.change(location, { scope, revision: note(scope, location).revision, ...value });
}
function share(scope: MemoryScope, excerpt: string) {
  const [channel] = notes.snapshot(at).channels;
  return change(scope, { action: "share", channelId: channel.id, audience: channel.audience, excerpt });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ds-memory-"));
  space = join(root, "项目");
  mkdirSync(space);
  files.clear();
  enabled = true;
  room = { id: "design", name: "设计", memberIds: ["A", "B"], createdAt: 1 };
  const id = (bot: string, thread: string, scope: string) => scope === "bot" ? bot : bot + "/" + thread;
  source = {
    dataDir: join(root, "data"),
    context: (_bot, thread) => thread === "deleted" ? undefined : { enabled, workspace: thread === "outside" ? undefined : space },
    channels: () => [room, { ...room, id: "dm", dm: true }, { ...room, id: "foreign", memberIds: ["C"] }],
    native: {
      read({ botId, threadId }, scope) {
        const path = id(botId, threadId, scope);
        const text = files.get(path) ?? "";
        return { path, text, hash: hashMemoryText(text), exists: files.has(path) };
      },
      change({ botId, threadId }, scope, text) {
        const path = id(botId, threadId, scope);
        if (text === null) files.delete(path);
        else files.set(path, text);
      },
    },
  };
  notes = new ScopedMemory(source);
});
afterEach(() => {
  notes.close();
  rmSync(root, { recursive: true, force: true });
});

it("在宿主内按工作区、Bot 和会话隔离，原文件只有一份，重启仍能读到", () => {
  change("global", { action: "save", text: "全局甲" });
  change("project", { action: "save", text: "工程乙" });
  change("bot", { action: "save", text: "角色丙" });
  change("thread", { action: "save", text: "私聊丁" });
  expect([...files.entries()]).toEqual([["A", "角色丙"], ["A/T1", "私聊丁"]]);
  notes.close();
  notes = new ScopedMemory(source);
  const here = notes.direct("A", "T1", true, true);
  expect(here.extra).toContain("全局甲");
  expect(here.extra).toContain("工程乙");
  expect(here.extra).not.toContain("角色丙");
  expect(here.work).toContain("角色丙");
  expect(here.work).toContain("私聊丁");
  expect(notes.direct("A", "T3", true, true).work).not.toContain("私聊丁");
  expect(notes.direct("B", "T2", true, true).work).not.toContain("角色丙");
  expect(note("project", otherBot).doc.text).toBe("工程乙");
  expect(notes.direct("A", "outside", true, true).extra).not.toContain("工程乙");
  expect(notes.direct("A", "outside", true, true).extra).toContain("全局甲");
  expect(notes.direct("A", "T1", false, true).work).toBe("");
  enabled = false;
  expect(notes.direct("A", "T1", true, true).work).toBe("");
});

it("同名项目重建后不复用旧项目笔记，拒绝来自旧授权的修改", () => {
  change("project", { action: "save", text: "原项目的记忆" });
  const { revision } = note("project");
  renameSync(space, space + "原件");
  mkdirSync(space);
  expect(note("project").doc.text).toBe("");
  expect(() => notes.change(at, { scope: "project", action: "save", revision, text: "旧草稿" })).toThrow("改变");
  expect(note("project").doc.text).toBe("");
});

it("使用真实工作区授权，三个引擎可接续同一项目，撤销目录后不再给频道提供片段", () => {
  const settings = new WorkSettings(source.dataDir);
  source.context = (bot, thread) => {
    const choice = settings.read(bot, thread, "");
    return { enabled: true, workspace: choice.confirmed ? choice.workspace : undefined };
  };
  const confirm = (engine: "dsh" | "codex" | "claude") => settings.save("A", "T1", {
    mode: "work", engine, workspace: space, confirmed: true,
  });
  try {
    expect(notes.snapshot(at).project).toBeUndefined();
    confirm("dsh");
    change("project", { action: "save", text: "项目约定" });
    share("project", "约定");
    for (const engine of ["dsh", "codex", "claude"] as const) {
      confirm(engine);
      expect(notes.direct("A", "T1", true, true).work).toContain("项目约定");
      expect(notes.direct("A", "T2", true, true).work).not.toContain("项目约定");
    }
    expect(notes.channel("A", "design")).toContain("约定");
    settings.save("A", "T1", { mode: "chat", engine: "dsh", workspace: "", confirmed: false });
    expect(notes.channel("A", "design")).toBe("");
    expect(notes.direct("A", "T1", true, true).work).not.toContain("项目约定");
    confirm("dsh");
    expect(note("project").doc.text).toBe("项目约定");
    expect(note("project").shares).toEqual([]);
  } finally { settings.close(); }
});

it("共享仅限选中原文、授权 Bot 和频道，成员变化令原授权失效", () => {
  change("thread", { action: "save", text: "仅我可见。\n集合在图书馆。" });
  expect(notes.channel("A", "design")).toBe("");
  expect(notes.snapshot(at).channels.map(c => c.id)).toEqual(["design"]);
  expect(() => share("thread", "并非原文")).toThrow("连续");
  share("thread", "集合在图书馆。");
  expect(notes.channel("A", "design")).toContain("集合在图书馆。");
  expect(notes.channel("A", "design")).not.toContain("仅我");
  expect(notes.channel("B", "design")).toBe("");
  expect(notes.channel("A", "dm")).toBe("");
  const [old] = notes.snapshot(at).channels;
  room.memberIds.push("C");
  expect(() => change("thread", { action: "share", channelId: room.id, audience: old.audience, excerpt: "集合" })).toThrow("改变");
  notes.checkAudience(room.id);
  room.memberIds.pop();
  expect(notes.channel("A", "design")).toBe("");
  expect(note("thread").shares).toEqual([]);
});

it("外部文件发生变化时撤销片段，恢复旧正文不复活旧授权", () => {
  files.set("A", "小组计划");
  share("bot", "小组");
  const { revision } = note("bot");
  files.set("A", "其他内容");
  expect(notes.channel("A", "design")).toBe("");
  expect(() => notes.change(at, { scope: "bot", action: "save", text: "覆盖", revision })).toThrow("改变");
  expect(note("bot").changes[0].action).toBe("external");
  files.set("A", "小组计划");
  expect(notes.channel("A", "design")).toBe("");
});

it.each(["global", "project", "bot", "thread"] as const)("%s 支持审阅、停用、授权、撤回和清空", scope => {
  const line = "只在原文保存的资料";
  change(scope, { action: "save", text: line });
  share(scope, line);
  expect(notes.channel("A", "design")).toContain(line);
  change(scope, { action: "revoke", channelId: "design" });
  expect(notes.channel("A", "design")).not.toContain(line);
  share(scope, line);
  change(scope, { action: "disable" });
  expect(notes.direct("A", "T1", true, true).work).not.toContain(line);
  if (scope === "bot") expect(notes.botEnabled("A")).toBe(false);
  expect(note(scope).doc.text).toBe(line);
  expect(() => share(scope, line)).toThrow("权限");
  change(scope, { action: "enable" });
  expect(notes.channel("A", "design")).toBe("");
  expect(notes.direct("A", "T1", true, true).work).toContain(line);
  change(scope, { action: "erase" });
  expect(note(scope).doc.text).toBe("");
  expect(note(scope).changes.map(x => x.action)).toEqual(["erase", "enable", "disable", "share", "revoke", "share", "save"]);
  expect(JSON.stringify(note(scope).changes)).not.toContain(line);
});

it("停用范围后仅允许向其他已启用的范围自动写入，禁止通过回退路径改写已停用的记忆", () => {
  const append = { action: "append" };
  change("thread", { action: "disable" });
  expect(notes.mayWrite("A", "T1", true, append)).toBe(false);
  expect(notes.mayWrite("A", "T2", true, append)).toBe(true);
  expect(notes.mayWrite("B", "T1", true, append)).toBe(true);
  expect(notes.mayWrite("A", "T1", true, { ...append, scope: "everywhere" })).toBe(true);
  change("thread", { action: "enable" });
  change("bot", { action: "disable" });
  expect(notes.mayWrite("A", "T1", true, append)).toBe(true);
  expect(notes.mayWrite("A", "T1", false, append)).toBe(false);
  expect(notes.mayWrite("A", "T1", true, { action: "prefer" })).toBe(false);
  expect(notes.mayWrite("A", "T1", true, { action: "forget" })).toBe(false);
  const replace = { action: "replace", oldText: "旧笔记" };
  expect(notes.mayWrite("A", "T1", true, replace)).toBe(false);
  expect(notes.mayWrite("A", "T1", true, { ...replace, scope: "thread" })).toBe(true);
});

it("删除源会话或频道即撤销授权，历史不再携带源会话的痕迹", () => {
  change("global", { action: "save", text: "资料内容" });
  share("global", "资料");
  notes.forget({ type: "group.deleted", groupId: "design" });
  expect(notes.channel("A", "design")).toBe("");
  share("global", "资料");
  notes.forget({ type: "thread.deleted", threadId: "T1", botId: "A" });
  expect(notes.channel("A", "design")).toBe("");
  expect(note("global", otherBot).changes).toHaveLength(0);
});

it("依据宿主验证权限，读体期间撤销授权仍会拒绝，忽略客户端自行声明的工作区", async () => {
  let allowed = false;
  const service = createMemoryScopes({ ...source, allowed: () => allowed });
  const endpoint = "/api/work/bots/A/threads/T1/memory";
  async function request(method = "GET", body?: unknown, revoke = false, path = endpoint) {
    const json = vi.fn(), setHeader = vi.fn();
    const out = await service.route({
      req: {} as IncomingMessage, res: { setHeader } as unknown as ServerResponse,
      url: new URL(path, "http://127.0.0.1"), auth: { kind: "loopback", scopes: ["admin"] }, path, method, json,
      readBody: vi.fn(async () => { if (revoke) allowed = false; return body; }),
    });
    return { out, status: json.mock.calls[0]?.[1], body: json.mock.calls[0]?.[2], setHeader };
  }
  try {
    expect((await request("GET", null, false, endpoint + "/else")).out).toBe(PASS);
    expect((await request()).status).toBe(403);
    allowed = true;
    const res = await request();
    expect(res.setHeader).toHaveBeenCalledWith("cache-control", "private, no-store");
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(root);
    const patch = { scope: "global", action: "save", revision: res.body.scopes[0].revision, text: "测试" };
    expect((await request("PATCH", { ...patch, workspace: "other" })).status).toBe(400);
    expect((await request("PATCH", patch, true)).status).toBe(403);
    allowed = true;
    expect((await request("PATCH", patch)).status).toBe(200);
    expect((await request("PATCH", patch)).status).toBe(409);
    expect((await request("POST")).status).toBe(405);
  } finally { service.close(); }
});

it("各协议仅在系统上下文拼入记忆，保持原生用户消息和缓存标记不变", () => {
  const user = { role: "user", content: "正文" };
  const previous = [{ type: "text", text: "系统", cache_control: { type: "ephemeral" } }];
  const messages = { system: previous, messages: [user] };
  attachWorkNotes("messages", messages, "\n资料");
  expect(messages.system).toEqual([...previous, { type: "text", text: "\n资料" }]);
  expect(previous).toHaveLength(1);
  const chat = { messages: [{ role: "system", content: "原始" }, user] };
  attachWorkNotes("chat", chat, "\n新资料");
  expect(chat.messages[0].content).toBe("原始\n新资料");
  expect(chat.messages[1]).toBe(user);
  const responses = { instructions: "原始" };
  attachWorkNotes("responses", responses, "\n新资料");
  expect(responses.instructions).toBe("原始\n新资料");
  expect(user.content).toBe("正文");
});

it.each(["chat", "responses", "messages"] as const)("%s 在同一工作网关逐次读取授权，原生会话不保存记忆副本", wire => {
  const target = pinTarget({
    instanceId: "work-fixture", model: "fixture-model", url: "http://127.0.0.1:3001/v1",
    key: "memory-test-placeholder", protocol: wire,
    currentNotes: () => notes.direct("A", "T1", true, true).work,
  });
  const input = wire === "responses"
    ? { model: target.alias, input: "会话正文" }
    : { model: target.alias, messages: [{ role: "user", content: "会话正文" }] };
  const deliver = () => routeRequest(target, wire, input).body;
  change("thread", { action: "save", text: "会话资料" });
  expect(deliver()).toContain("会话资料");
  expect(JSON.stringify(input)).not.toContain("会话资料");
  change("thread", { action: "disable" });
  expect(deliver()).not.toContain("会话资料");
  expect(deliver()).toContain("会话正文");
});
