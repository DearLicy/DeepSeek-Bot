// @vitest-environment happy-dom
import { act, createElement, Fragment, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PagesDevices } from "../components/PagesDevices";
import { PagePairing } from "../components/PagesPairing";
import { PagesConnection, PagesEnginesEntry } from "../components/PagesConnection";
import { SettingsLook } from "../components/SettingsPrimitives";
import { setRelayLink } from "../lib/relay-server";
import { pagesPairedLink } from "./client";
import { storePairing } from "./storage";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  dispatch: vi.fn(),
  state: {
    selectedId: "engineer", newChat: false, connected: true,
    bots: [{ id: "engineer", name: "工程师", threadId: "thread-A", tasks: [{ threadId: "thread-A", title: "工作交接" }] }],
  },
}));
vi.mock("@/state/api", () => ({ api: fixture.api }));
vi.mock("@/state/store-select", () => ({
  useStoreDispatch: () => fixture.dispatch,
  useStoreSelector: (selector: (value: typeof fixture.state) => unknown) => selector(fixture.state),
}));
vi.mock("@/lib/live-events", () => ({ retryLiveEvents: vi.fn() }));

const server = "https://my.example.test";
const origin = "https://app.example.test";
const code = "7KQ2-M9XD-H4TP";
const grant = {
  id: "00000000-1111-4222-9333-444444444444", label: "我的浏览器",
  botId: "engineer", threadId: "thread-A", view: false, expiresAt: Date.now() + 3600_000,
};
let root: Root, host: HTMLDivElement;
const render = async (...children: ReactNode[]) => {
  await act(async () => root.render(createElement(SettingsLook.Provider, { value: true }, createElement(Fragment, null, ...children))));
};
const field = (name: string) => host.querySelector<HTMLInputElement>("[data-pages-" + name + "]")!;
const click = async (name: string) => {
  expect(field(name)).toBeTruthy();
  await act(async () => field(name).click());
};
const confirm = async () => {
  const button = [...document.querySelectorAll("button")].find(item => item.textContent === "确认撤销");
  expect(button).toBeTruthy();
  await act(async () => button!.click());
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubEnv("VITE_DEEPSEEK_PAGES", "1");
  vi.spyOn(window.location, "reload").mockImplementation(() => {});
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fixture.state.newChat = false;
  fixture.api.mockReset();
  fixture.dispatch.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setRelayLink(null);
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("工作引擎入口通过原设置动作打开设备页，不发安装请求", async () => {
  await render(createElement(PagesConnection), createElement(PagesEnginesEntry));
  await click("engine-pair");
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "devices" });
  expect(fixture.api).not.toHaveBeenCalled();
});

it("一次粘贴自动分开地址和短码，默认只在本标签页使用，不自动连接", async () => {
  await render(createElement(PagePairing));
  expect(field("remember").getAttribute("aria-checked")).toBe("false");
  expect(field("join").disabled).toBe(true);
  const clipboard = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(clipboard, "clipboardData", { value: { getData: () => server + "\n" + code } });
  await act(async () => { field("server").dispatchEvent(clipboard); });
  expect(clipboard.defaultPrevented).toBe(true);
  expect(field("server").value).toBe(server);
  expect(field("code").value).toBe(code);
  expect(field("code").type).toBe("password");
  expect(field("join").disabled).toBe(false);
  await click("remember");
  expect(field("remember").getAttribute("aria-checked")).toBe("true");
  expect(fixture.api).not.toHaveBeenCalled();
});

it("只有确认工作区的会话才签发一次性码，原生画面权限默认关闭", async () => {
  fixture.api.mockImplementation(async (path: string) => {
    if (path === "/api/pages/codes") return { code, expiresAt: Date.now() + 120_000, origin, server };
    return { enabled: true, origin, server, devices: [] };
  });
  await render(createElement(PagesDevices));
  expect(host.textContent).toContain("工程师 · 工作交接");
  expect(field("view").getAttribute("aria-checked")).toBe("false");
  await click("issue");
  const [, init] = fixture.api.mock.calls.find(([path]) => path === "/api/pages/codes")!;
  expect(JSON.parse(init.body)).toEqual({ botId: grant.botId, threadId: grant.threadId, view: false });
  expect(field("issued").textContent).toBe(code);
  expect(field("issue").disabled).toBe(true);
  expect(field("view").disabled).toBe(true);
});

it("同意画面权限后仍须由服务端核对工作区，失败时不显示配对码", async () => {
  fixture.api.mockImplementation(async (path: string) => {
    if (path === "/api/pages/codes") throw { status: 409 };
    return { enabled: true, origin, server, devices: [] };
  });
  await render(createElement(PagesDevices));
  await click("view");
  await click("issue");
  const [, init] = fixture.api.mock.calls.find(([path]) => path === "/api/pages/codes")!;
  expect(JSON.parse(init.body).view).toBe(true);
  expect(host.textContent).toContain("确认工作区");
  expect(field("issued")).toBeNull();
  expect(field("issue").disabled).toBe(false);
});

it("新建未落盘会话无签发按钮权限，已配对设备可单独撤销", async () => {
  fixture.state.newChat = true;
  let devices = [{ ...grant, createdAt: Date.now() }];
  fixture.api.mockImplementation(async (_path: string, init?: RequestInit) => {
    if (init?.method === "DELETE") { devices = []; return { ok: true }; }
    return { enabled: true, origin, server, devices };
  });
  await render(createElement(PagesDevices));
  expect(field("issue").disabled).toBe(true);
  await click("remove");
  expect(fixture.api.mock.calls.some(([, request]) => request?.method === "DELETE")).toBe(false);
  await confirm();
  expect(fixture.api).toHaveBeenCalledWith("/api/pages/devices/" + grant.id, expect.objectContaining({ method: "DELETE" }));
  expect(field("remove")).toBeNull();
});

it("已配对网页可撤销自身，展示会话和查看权限，界面不读取凭据", async () => {
  fixture.api.mockResolvedValue({ ok: true });
  const token = "omb_sess_" + "j".repeat(43);
  await storePairing({ ...grant, remember: false, server }, token);
  setRelayLink(pagesPairedLink()!);
  await render(createElement(PagesConnection), createElement(PagePairing));
  expect(host.textContent).toContain("未授权查看 DSH 画面");
  expect(host.textContent).toContain("工程师 · 工作交接");
  expect(host.outerHTML.includes(token)).toBe(false);
  await click("revoke");
  expect(fixture.api).not.toHaveBeenCalled();
  await confirm();
  expect(fixture.api).toHaveBeenCalledWith("/api/pages/session", expect.objectContaining({ method: "DELETE" }));
  expect(sessionStorage.length).toBe(0);
});
