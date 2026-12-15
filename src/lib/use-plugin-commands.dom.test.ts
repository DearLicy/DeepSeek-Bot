// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Plugin, PluginSnapshot } from "../../shared/plugins/types.ts";
import { currentPluginCommand, extensionContext, pluginCommands } from "./plugin-commands";
import { relayLink, setRelayLink } from "./relay-server";
import { usePluginCommands } from "./use-plugin-commands";

const fixture = vi.hoisted(() => ({ owner: true, api: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.owner }));
vi.mock("@/state/api", () => ({ api: fixture.api }));

const plugin: Plugin = {
  id: "notes", name: "笔记助手", author: "小文", description: "整理资料", version: "1.0.0", format: 2,
  permissions: ["draft"], commands: [
    { label: "撰写", target: "draft", template: "给定材料" },
    { label: "整理", target: "draft", template: "按清单整理", slash: "notes" },
  ],
};
const snapshot: PluginSnapshot = {
  host: "desktop", botId: "bot1", threadId: "chat1", workspace: "workspace", revision: 5,
  builtin: [], sources: [], available: ["notes"], installed: [
    { enabled: true, config: { language: "先前的配置" }, plugin },
    { enabled: true, config: {}, plugin: { ...plugin, id: "other", commands: [{ ...plugin.commands[1], slash: "other" }] } },
    { enabled: false, config: {}, plugin: { ...plugin, id: "inactive", commands: [{ ...plugin.commands[1], slash: "inactive" }] } },
  ],
};
let container: HTMLDivElement;
let root: Root;
function Menu({ bot, thread, active }: { bot?: string; thread: string; active: boolean }) {
  const commands = usePluginCommands(bot, thread, active);
  return commands.map(item => item.label).join(",");
}
function render(active: boolean, bot?: string, thread = "chat1") {
  flushSync(() => root.render(createElement(Menu, { active, bot, thread })));
}
beforeEach(() => {
  vi.resetAllMocks();
  fixture.owner = true;
  fixture.api.mockResolvedValue(snapshot);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  setRelayLink(null);
  vi.unstubAllEnvs();
});

it("已配对网页不会向个人服务读取扩展目录", () => {
  vi.stubEnv("VITE_DEEPSEEK_PAGES", "1");
  setRelayLink({ fetch: vi.fn(), close: vi.fn() });
  render(true, "bot1");
  expect(fixture.api).not.toHaveBeenCalled();
  expect(container.textContent).toBe("");
});

it("菜单只包含宿主允许的已启用命令，定位信息不携带配置、模板或设备连接", () => {
  const context = extensionContext(null, "bot1", "chat1");
  const entries = pluginCommands(snapshot, context);
  expect(entries).toEqual([{
    id: "notes", kind: "plugin", label: "/notes", description: "笔记助手 · 整理",
    target: { context, revision: 5, workspace: "workspace", plugin: "notes", version: "1.0.0", command: 1, slash: "notes" },
  }]);
  const target = entries[0].target;
  expect(currentPluginCommand(target, snapshot, null)).toBe(true);
  for (const change of [{ threadId: "chat2" }, { botId: "bot2" }, { workspace: "new" }, { revision: 6 }, { available: [] }]) {
    expect(currentPluginCommand(target, { ...snapshot, ...change }, null)).toBe(false);
  }
  setRelayLink({ fetch: vi.fn(), close: vi.fn() });
  expect(currentPluginCommand(target, snapshot, relayLink())).toBe(false);
});

it("关闭菜单、群聊、未保存会话、非管理用户都无需请求扩展，打开菜单只读当前会话一次", async () => {
  render(false, "bot1");
  render(true);
  render(true, "bot1", "new-chat-bot1");
  fixture.owner = false;
  render(true, "bot1");
  expect(fixture.api).not.toHaveBeenCalled();
  fixture.owner = true;
  render(true, "bot1");
  await vi.waitFor(() => expect(container.textContent).toBe("/notes"));
  render(true, "bot1");
  expect(fixture.api).toHaveBeenCalledExactlyOnceWith("/api/plugins/bots/bot1/threads/chat1", expect.objectContaining({ signal: expect.anything() }));
  render(false, "bot1");
  expect(container.textContent).toBe("");
});

it("切换会话会中止旧查询，无法读取扩展时仍允许原始菜单继续工作", async () => {
  let resolve!: (result: PluginSnapshot) => void;
  fixture.api.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  fixture.api.mockRejectedValueOnce(new Error("network"));
  render(true, "bot1");
  const signal = fixture.api.mock.calls[0][1].signal;
  render(true, "bot1", "chat2");
  expect(signal.aborted).toBe(true);
  resolve(snapshot);
  render(true, "bot1", "chat2");
  await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledTimes(2));
  expect(container.textContent).toBe("");
});
