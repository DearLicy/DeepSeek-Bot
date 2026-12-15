// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setRelayLink } from "@/lib/relay-server";
import { ChatTransferSettings } from "./ChatTransferSettings";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/state/api", () => ({ api }));
vi.mock("@/lib/i18n", () => ({ t: (name: string) => name }));
const summary = { sessions: 1, duplicates: 0, messages: 1, files: 0, missing: 0 };
const record = (id: string, text: string) => ({
  id, title: "旧版会话 " + id, createdAt: 1, updatedAt: 2,
  messages: [{ role: "user", at: 1, text, files: [] }],
});
const archive = { version: 1, sessions: [record("a", "希望迁移"), record("b", "应当留在本机")] };
const posted = () => api.mock.calls.flatMap(([, init]) => init?.method === "POST" ? [JSON.parse(init.body)] : []);
let root: Root;
let host: HTMLDivElement;
function render(local = false) {
  if (local) setRelayLink({ localPages: true, fetch: vi.fn(), close: vi.fn() });
  flushSync(() => root.render(createElement(ChatTransferSettings)));
}
function pick(data = archive) {
  const input = host.querySelector<HTMLInputElement>("[data-transfer-file]")!;
  Object.defineProperty(input, "files", { configurable: true, value: [new File([JSON.stringify(data)], "sample.json")] });
  flushSync(() => input.dispatchEvent(new Event("change", { bubbles: true })));
}
function click(text: string) {
  const button = [...document.querySelectorAll("button")].find(item => item.textContent === text);
  expect(button).toBeDefined();
  flushSync(() => button!.click());
}
const visible = (text: string) => vi.waitFor(() => expect(document.body.textContent).toContain(text));

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  api.mockReset().mockImplementation(async (_url: string, init?: RequestInit) => {
    if (init?.method !== "POST") return {};
    const data = JSON.parse(String(init.body));
    if (data.action === "preview") return { token: "test", summary };
    if (data.action === "confirm") return { backupId: "backup", summary };
    if (data.action === "undo") return { ok: true };
    throw new Error("意外操作");
  });
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  setRelayLink(null);
});

it("本地预览和取消不上传内容，服务只收到选定会话，确认后才导入", async () => {
  render();
  pick();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"][aria-label="本地预览"]')).not.toBeNull());
  expect(posted()).toHaveLength(0);
  click("取消");
  expect(posted()).toHaveLength(0);
  pick();
  await visible("旧版会话 b");
  const last = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].at(-1)!;
  flushSync(() => last.click());
  click("发送并检查重复");
  await visible("核对导入内容");
  expect(posted()).toHaveLength(1);
  expect(posted()[0].archive.sessions).toHaveLength(1);
  expect(JSON.stringify(posted())).not.toContain("应当留在本机");
  click("备份并导入");
  await visible("撤销导入");
  expect(posted()[1]).toEqual({ action: "confirm", token: "test" });
  click("撤销导入");
  click("取消");
  expect(posted()).toHaveLength(2);
  click("撤销导入");
  click("确认撤销");
  await visible("已撤销上次导入");
  expect(posted()[2]).toEqual({ action: "undo", backupId: "backup", approved: true });
  expect(host.textContent).toContain("下载备份");
});

it("浏览器模式不向主机发送数据，切换设备后旧预览失效", async () => {
  render(true);
  pick();
  await visible("检查重复");
  expect(document.body.textContent).not.toContain("发送并检查重复");
  setRelayLink(null);
  click("检查重复");
  await visible("当前设备已改变");
  expect(posted()).toHaveLength(0);
});

it("受限远程设备没有迁移入口，含凭据的备份不交给服务", async () => {
  setRelayLink({ fetch: vi.fn(), close: vi.fn() });
  render();
  expect(host.querySelector("[data-transfer-file]")).toBeNull();
  expect(api).not.toHaveBeenCalled();
  flushSync(() => root.render(null));
  setRelayLink(null);
  render();
  pick({ version: 1, sessions: [record("a", "Bearer " + "r".repeat(24))] });
  await visible("密钥或登录凭据");
  expect(posted()).toHaveLength(0);
  expect(document.body.textContent).not.toContain("r".repeat(24));
});

it("网页从不自动读旧站聊天，点击找回仅在本地预览并可先下载", async () => {
  render(true);
  expect(posted()).toHaveLength(0);
  api.mockResolvedValueOnce(archive);
  click("找回旧版聊天");
  await visible("旧版会话 a");
  expect(posted()).toEqual([{ action: "recover", approved: true }]);
  expect(document.body.textContent).toContain("下载所选会话的备份");
  click("取消");
  expect(posted()).toHaveLength(1);
});
