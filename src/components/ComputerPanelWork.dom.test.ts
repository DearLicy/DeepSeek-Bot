// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComputerPanelWork } from "./ComputerPanelWork";

const fixture = vi.hoisted(() => ({
  read: vi.fn(), covered: false, moved: null as (() => void) | null,
}));
vi.mock("@/state/work", () => ({ getWorkThread: fixture.read }));
vi.mock("@/lib/native-view-obscured", () => ({ useNativeViewObscured: () => fixture.covered }));
vi.mock("@/lib/follow-bounds", () => ({
  followBounds: (_element: HTMLElement, onMove: () => void) => {
    fixture.moved = onMove;
    return () => { fixture.moved = null; };
  },
}));
const bridge = {
  open: vi.fn(async (_input: { viewId: string }) => true),
  layout: vi.fn(async (_input: { viewId: string; bounds: DesktopWorkspaceBounds | null }) => true),
  hide: vi.fn(async (_input: { viewId: string }) => true),
  onLost: vi.fn((_callback: (viewId: string) => void) => vi.fn()),
};
const state = { confirmed: true, engine: "dsh", current: { engine: "dsh", phase: "running", sessionId: "same-session", model: "deepseek-flash" } };
let root: Root;
let host: HTMLDivElement;
const render = (threadId = "project", busy = true) => act(async () => {
  root.render(createElement(ComputerPanelWork, {
    key: threadId, botId: "engineer", threadId, busy, children: createElement("div", null, "电脑预览"),
  }));
});
const click = (text: string) => act(async () => {
  [...host.querySelectorAll("button")].find((button) => button.textContent?.includes(text))!.click();
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ogb", { workView: bridge });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(80, 60, 425, 478));
  fixture.covered = false;
  fixture.read.mockReset().mockResolvedValue(state);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("原始计算机页面保留，点击才请求指定的同一 DSH 会话，隐藏只回收视图", async () => {
  await render();
  expect(fixture.read).toHaveBeenCalledWith("engineer", "project", expect.any(AbortSignal), true);
  expect(host.textContent).toContain("电脑预览");
  expect(bridge.open).not.toHaveBeenCalled();
  await click("接管 DSH");
  expect(bridge.open).toHaveBeenCalledExactlyOnceWith({
    viewId: expect.any(String), botId: "engineer", threadId: "project", sessionId: "same-session",
  });
  expect(host.querySelector("[data-work-view=ready]")).not.toBeNull();
  const { viewId } = bridge.open.mock.calls[0]![0];
  expect(bridge.layout).toHaveBeenLastCalledWith({ viewId, bounds: { x: 80, y: 60, width: 425, height: 478 } });
  expect(host.textContent).not.toContain("电脑预览");
  await click("隐藏 DSH");
  expect(bridge.hide).toHaveBeenCalledExactlyOnceWith({ viewId });
  expect(fixture.moved).toBeNull();
  expect(host.textContent).toContain("电脑预览");
  await click("接管 DSH");
  expect(bridge.open.mock.calls[1]![0].viewId).not.toBe(viewId);
  expect(bridge.open.mock.calls[1]![0]).toMatchObject({ sessionId: "same-session" });
});

it("弹窗覆盖和恢复只更新位置，切到其他线程时销毁旧视图", async () => {
  await render();
  await click("接管 DSH");
  fixture.covered = true;
  await render();
  expect(bridge.layout.mock.calls.at(-1)?.[0].bounds).toBeNull();
  fixture.covered = false;
  await render();
  expect(bridge.layout.mock.calls.at(-1)?.[0].bounds?.width).toBe(425);
  expect(bridge.open).toHaveBeenCalledTimes(1);
  fixture.read.mockResolvedValue({ ...state, confirmed: false });
  await render("another");
  expect(bridge.hide).toHaveBeenCalledTimes(1);
  expect(host.textContent).toBe("电脑预览");
});

it("审批失效后回收视图，其他引擎和等待提交的任务不出现 DSH 入口", async () => {
  await render();
  await click("接管 DSH");
  fixture.read.mockResolvedValue({ ...state, confirmed: false });
  await render("project", false);
  expect(bridge.hide).toHaveBeenCalledTimes(1);
  expect(host.textContent).toBe("电脑预览");
  for (const engine of ["codex", "claude"]) {
    fixture.read.mockResolvedValue({ ...state, current: { ...state.current, engine } });
    await render(engine);
    expect(host.textContent).toBe("电脑预览");
  }
  for (const phase of ["preparing", "submitted", "accepted"]) {
    fixture.read.mockResolvedValue({ ...state, current: { ...state.current, phase } });
    await render(phase);
    expect(host.textContent).toBe("电脑预览");
  }
});

it("浏览器查看须单独确认，不请求桌面权限", async () => {
  vi.stubGlobal("ogb", undefined);
  await render();
  expect(host.querySelector("[data-work-preview-toggle]")?.textContent).toBe("查看 DSH");
  expect(host.querySelector("[data-work-preview]")).toBeNull();
  expect(host.querySelector("[data-work-preview-confirm]")).toBeNull();
  expect(bridge.open).not.toHaveBeenCalled();
});

it("拒绝显示登录错误的原文，重试时重新申请视图", async () => {
  bridge.open.mockRejectedValueOnce(new Error("private-url"));
  await render();
  await click("接管 DSH");
  expect(host.querySelector("[role=alert]")?.textContent).toContain("无法打开");
  expect(host.textContent).not.toContain("private-url");
  await click("重新打开");
  expect(bridge.open).toHaveBeenCalledTimes(2);
  expect(bridge.hide).toHaveBeenCalledTimes(1);
  expect(host.querySelector("[data-work-view=ready]")).not.toBeNull();
});

it("只在当前视图失效时提示重试，退出会话后取消监听", async () => {
  await render();
  await click("接管 DSH");
  const [notify] = bridge.onLost.mock.calls[0]!;
  const { viewId } = bridge.open.mock.calls[0]![0];
  await act(async () => notify("previous"));
  expect(host.querySelector("[data-work-view=ready]")).not.toBeNull();
  await act(async () => notify(viewId));
  expect(host.querySelector("[data-work-view=failed]")).not.toBeNull();
  await click("隐藏 DSH");
  expect(bridge.onLost.mock.results[0]!.value).toHaveBeenCalledTimes(1);
});
