// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageCredentialChoice } from "./PageCredentialChoice";

const local = vi.hoisted(() => ({ request: vi.fn(), active: true }));
vi.mock("../../state/api", () => ({ api: local.request }));
vi.mock("../../lib/relay-server", () => ({ relayLink: () => ({ localPages: local.active }) }));

let root: Root;
let host: HTMLDivElement;
const control = () => host.querySelector<HTMLButtonElement>("[data-page-credentials]")!;
const render = () => act(async () => { root.render(createElement(PageCredentialChoice)); });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  local.active = true;
  local.request.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("在网页本地仅由用户点击切换记住密钥，不发送密钥本身", async () => {
  local.request.mockResolvedValueOnce({ remember: false }).mockResolvedValueOnce({ remember: true }).mockResolvedValueOnce({ remember: false });
  await render();
  expect(local.request).toHaveBeenCalledTimes(1);
  expect(control().getAttribute("aria-checked")).toBe("false");
  await act(async () => control().click());
  expect(local.request).toHaveBeenLastCalledWith("/api/deepseek/remember", { method: "PATCH", body: '{"remember":true}' });
  expect(control().getAttribute("aria-checked")).toBe("true");
  expect(host.textContent).toContain("同站点脚本可以读取");
  await act(async () => control().click());
  expect(local.request).toHaveBeenLastCalledWith("/api/deepseek/remember", { method: "PATCH", body: '{"remember":false}' });
  expect(control().getAttribute("aria-checked")).toBe("false");
});

it("撤回长期保存失败时保留原状态并提示原因", async () => {
  local.request.mockResolvedValueOnce({ remember: true }).mockRejectedValueOnce(new Error("内部错误"));
  await render();
  await act(async () => control().click());
  expect(control().getAttribute("aria-checked")).toBe("true");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("存储权限");
  expect(host.textContent).not.toContain("内部错误");
});

it("在切换到配对设备后，不把浏览器偏好提交到远端", async () => {
  local.request.mockResolvedValueOnce({ remember: false });
  await render();
  local.active = false;
  await act(async () => { control().click(); window.dispatchEvent(new Event("storage")); });
  expect(local.request).toHaveBeenCalledTimes(1);
});
