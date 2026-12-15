// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkComputerAccess } from "./WorkComputerAccess";

const fixture = vi.hoisted(() => ({ request: vi.fn(), remote: false }));
vi.mock("@/state/api", () => ({ api: fixture.request }));
vi.mock("@/lib/relay-server", () => ({ relayLink: () => fixture.remote ? {} : null }));
vi.mock("@/lib/page-visible", () => ({ usePageVisible: () => true }));

let root: Root;
let container: HTMLDivElement;
const render = async (sessionId = "first") => act(async () => {
  root.render(createElement(WorkComputerAccess, { botId: "bot", threadId: "thread", sessionId }));
});
const click = (text: string) => act(async () => {
  const button = [...container.querySelectorAll("button")].find(item => item.textContent === text);
  expect(button, text).toBeDefined();
  button!.click();
});
const state = { platform: "macos", helper: true, enabled: false, ready: false, busy: false, phase: "idle", applications: [] };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.remote = false;
  fixture.request.mockReset().mockResolvedValue(state);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("展开才查询，远程配对不请求设备权限", async () => {
  fixture.remote = true;
  await render();
  expect(container.textContent).toBe("");
  fixture.remote = false;
  await render();
  expect(fixture.request).not.toHaveBeenCalled();
  await click("电脑操作权限");
  expect(fixture.request.mock.calls[0]?.[0]).toBe("/api/work/bots/bot/threads/thread/computer?sessionId=first");
  expect(container.textContent).toContain("为此会话启用");
});
it("在当前会话请求 macOS 权限并按应用撤销，切换后不复用旧状态", async () => {
  const id = "a".repeat(64);
  await render();
  await click("电脑操作权限");
  fixture.request.mockResolvedValue({ ...state, enabled: true, screenRecording: true, applications: [{ id, name: "文稿" }] });
  await click("为此会话启用");
  expect(container.textContent).toContain("请完成系统授权");
  expect(container.textContent).toContain("文稿");
  await click("请求权限");
  expect(JSON.parse(fixture.request.mock.calls.at(-1)![1].body)).toEqual({ action: "request", permission: "accessibility", sessionId: "first" });
  fixture.request.mockResolvedValue(state);
  await click("撤销");
  expect(JSON.parse(fixture.request.mock.calls.at(-1)![1].body)).toEqual({ action: "revoke", id, sessionId: "first" });
  expect(container.textContent).not.toContain("文稿");
  await render("second");
  expect(container.textContent).toBe("电脑操作权限");
});
it("Linux 不显示不受支持的授权按钮", async () => {
  fixture.request.mockResolvedValue({ ...state, platform: "other", helper: false });
  await render();
  await click("电脑操作权限");
  expect(container.textContent).toContain("沿用内置浏览器");
  expect(container.textContent).not.toContain("启用");
});
it("Windows 锁屏时不展示 macOS 操作，错误不回显原始路径", async () => {
  fixture.request.mockResolvedValue({ ...state, platform: "windows", enabled: true, sessionLocked: true });
  await render();
  await click("电脑操作权限");
  expect(container.textContent).toContain("解锁 Windows");
  expect(container.textContent).not.toContain("请求权限");
  fixture.request.mockRejectedValue(new Error("private path"));
  await click("刷新");
  expect(container.textContent).toContain("请在运行 DSH 的电脑上");
  expect(container.textContent).not.toContain("private");
});
