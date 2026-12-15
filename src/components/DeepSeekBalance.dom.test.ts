// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/state/api";
import { DeepSeekBalance } from "./DeepSeekBalance";

const network = vi.hoisted(() => vi.fn());
vi.mock("@/state/api", async (original) => ({ ...await original<typeof import("@/state/api")>(), api: network }));

const payload = (revision: string, total = "10.0400") => ({
  revision, checkedAt: Date.now(), available: true,
  accounts: [{ currency: "CNY", total, granted: "0.0400", toppedUp: "10.00" }, { currency: "USD", total: "1.20" }],
});
let root: Root;
let host: HTMLDivElement;
const render = (revision?: string, count = 1) => act(async () => {
  root.render(createElement(Fragment, null, Array.from({ length: count }, (_, key) => createElement(DeepSeekBalance, { revision, key }))));
});
const click = (selector: string) => act(async () => { document.querySelector<HTMLButtonElement>(selector)!.click(); });
const trigger = '[data-tour="deepseek-balance"]';
const refresh = '[data-menu-key="balance-refresh"]';

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  network.mockReset().mockResolvedValue(payload("one"));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("配置后自动获取，原菜单展示多币种充值与赠金并支持手动刷新和键盘关闭", async () => {
  await render();
  expect(document.querySelector(trigger)).toBeNull();
  expect(network).not.toHaveBeenCalled();
  await render("one");
  expect(network).toHaveBeenCalledExactlyOnceWith("/api/deepseek/balance", expect.objectContaining({ background: true, cache: "no-store" }));
  expect(host.textContent).toContain("¥10.0400");
  await click(trigger);
  const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
  for (const label of ["CNY 10.0400", "USD 1.20", "充值余额  10.00", "赠金余额  0.0400", "刷新余额"]) {
    expect(menu.textContent).toContain(label);
  }
  network.mockResolvedValueOnce(payload("one", "9.01"));
  await click(refresh);
  expect(network).toHaveBeenLastCalledWith("/api/deepseek/balance", expect.objectContaining({ background: false }));
  expect(menu.textContent).toContain("CNY 9.01");
  await act(async () => { menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(host.querySelector(trigger));
});

it("可见页面每分钟查询，隐藏期间暂停，回到前台和窗口恢复焦点时分别刷新", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await render("one");
  await act(async () => { vi.advanceTimersByTime(60_000); });
  expect(network).not.toHaveBeenCalled();
  visibility.mockReturnValue("visible");
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(network).toHaveBeenCalledTimes(1);
  await act(async () => { vi.advanceTimersByTime(59_999); });
  expect(network).toHaveBeenCalledTimes(1);
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(network).toHaveBeenCalledTimes(2);
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(network).toHaveBeenCalledTimes(3);
  visibility.mockReturnValue("hidden");
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); vi.advanceTimersByTime(180_000); });
  expect(network).toHaveBeenCalledTimes(3);
  await render();
  visibility.mockReturnValue("visible");
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); window.dispatchEvent(new Event("focus")); vi.advanceTimersByTime(120_000); });
  expect(network).toHaveBeenCalledTimes(3);
});

it("两个入口同一次查询，换账户清空旧值并拦截迟到的响应", async () => {
  const pending: Array<(value: unknown) => void> = [];
  network.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
  await render("one", 2);
  await act(async () => { window.dispatchEvent(new Event("focus")); vi.advanceTimersByTime(60_000); });
  expect(network).toHaveBeenCalledOnce();
  await act(async () => pending[0]!(payload("one")));
  expect(host.textContent?.match(/¥10\.0400/g)).toHaveLength(2);
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  const old = network.mock.calls[1]![1].signal as AbortSignal;
  await render("two");
  expect(old.aborted).toBe(true);
  expect(host.textContent).not.toContain("10.0400");
  await act(async () => pending[2]!(payload("two", "33.02")));
  await act(async () => pending[1]!(payload("one", "88.88")));
  expect(host.textContent).toContain("33.02");
  expect(host.textContent).not.toContain("88.88");
  network.mockResolvedValueOnce(payload("one", "77.77"));
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(host.textContent).not.toMatch(/33\.02|77\.77/);
});

it("网络失败保留同账户的旧余额并标注过期，撤销权限立即清空", async () => {
  await render("one");
  await click(trigger);
  network.mockRejectedValueOnce(new Error("unexpected-raw-message"));
  await click(refresh);
  expect(document.body.textContent).toContain("余额已过期");
  expect(document.body.textContent).toContain("10.0400");
  expect(document.body.textContent).not.toContain("unexpected-raw-message");
  network.mockRejectedValueOnce(new ApiError("unexpected-raw-message", 403));
  await click(refresh);
  expect(document.body.textContent).not.toContain("10.0400");
  expect(document.body.textContent).toContain("只有管理员");
});
