// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setRelayLink } from "@/lib/relay-server";
import { extensionContext, pluginCommands, type PluginCommandTarget } from "@/lib/plugin-commands";
import type { Bot } from "@/state/store";
import { sha256 } from "../../../packages/plugin-sdk/index.ts";
import type { DshBundle, DshBundleAction, DshBundles } from "../../../shared/dsh-bundles.ts";
import { createPluginStore } from "../../../shared/plugins/store.ts";
import type { Plugin, PluginRequest, PluginResult } from "../../../shared/plugins/types.ts";
import ExtensionDirectory from "./ExtensionDirectory";

const fixture = vi.hoisted(() => ({
  owner: true, api: vi.fn(), dispatch: vi.fn(), leave: vi.fn(), result: vi.fn(), shortcut: undefined as PluginCommandTarget | undefined,
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.owner }));
vi.mock("@/state/store-select", () => ({
  useStoreSelector: (selector: (state: unknown) => unknown) => selector({ selectedId: "bot1", pluginCommand: fixture.shortcut }),
  useStoreDispatch: () => fixture.dispatch,
}));
vi.mock("@/state/api", () => ({ api: fixture.api }));
vi.mock("../Select", () => ({ Select: "select" }));
vi.mock("./PluginActions", () => ({
  PluginActions: ({ result }: { result: PluginResult }) => { fixture.result(result); return result.label; },
}));

const bot = {
  id: "bot1", threadId: "chat1", name: "主助手", title: "", description: "", color: "blue", busy: false, notifications: false,
  unread: false, messages: [], modelSelection: { instanceId: "deepseekOfficial", model: "deepseek-v4-flash" },
} satisfies Bot;
const second = { ...bot, id: "bot2", threadId: "chat2", name: "新助手" };
const plugin: Plugin = {
  format: 1, id: "local-notes", name: "个人笔记", description: "快捷笔记", author: "小文", version: "1.0.0",
  commands: [{ label: "笔记", target: "draft", template: "整理笔记" }],
};
const service = "/api/plugins/bots/bot1/threads/chat1";
const native = "/api/work/bots/bot1/threads/chat1/bundles";
const ctx = { botId: bot.id, threadId: bot.threadId, owner: "owner", workspace: "d".repeat(64), authorized: () => true };
const index = "https://example.org/plugins/index.json";
const request = vi.fn<typeof fetch>();
let root: Root;
let element: HTMLDivElement;
let store: ReturnType<typeof createPluginStore>;
let requests: PluginRequest[];

function render(search = "", bots: Bot[] = [bot, second]) {
  flushSync(() => root.render(createElement(ExtensionDirectory, { bots, search, refresh: 0, onClose: fixture.leave })));
}
const button = (selector: string) => element.querySelector<HTMLButtonElement>(selector);
const ready = (selector: string) => vi.waitFor(() => {
  expect(button(selector)?.disabled, selector).toBe(false);
  expect(button(selector)?.closest("fieldset:disabled,[hidden]")).toBeNull();
});
const waitText = (text: string) => vi.waitFor(() => expect(element.textContent).toContain(text));
const tile = (id: string) => '[data-extension-tile="' + id + '"]';
const action = (name: string) => '[data-extension-action="' + name + '"]';
const confirm = "[data-extension-confirm]";
const dsh = '[data-extension-kind="dsh"]';
function click(selector: string) {
  const node = button(selector);
  expect(node?.disabled, selector).toBe(false);
  flushSync(() => node!.click());
}
function fill(selector: string, value: string) {
  const field = element.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  flushSync(() => {
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function submit(selector: string) {
  const form = element.querySelector(selector)!.closest("form")!;
  flushSync(() => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
}
async function start(id: string) {
  render();
  await ready(tile(id));
  click(tile(id));
  click(action("install"));
  await ready(confirm);
}

beforeEach(() => {
  vi.resetAllMocks();
  fixture.owner = true;
  requests = [];
  fixture.shortcut = undefined;
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
  let raw: string | null = null;
  store = createPluginStore({ host: "server", request, storage: {
    read: async () => raw,
    replace: async (previous, value) => { if (raw !== previous) return false; raw = value; return true; },
  } });
  fixture.api.mockImplementation(async (path: string, init: RequestInit) => {
    const context = path === service ? ctx : { ...ctx, botId: second.id, threadId: second.threadId };
    if (!init.body) return store.read(context);
    const body = JSON.parse(String(init.body));
    requests.push(body);
    return store.submit(context, body);
  });
});
afterEach(() => {
  flushSync(() => root.unmount());
  element.remove();
  setRelayLink(null);
  vi.unstubAllEnvs();
});

it("纯网页仍能管理助手扩展，原生包直接打开配对且不向工作宿主发请求", async () => {
  vi.stubEnv("VITE_DEEPSEEK_PAGES", "1");
  render();
  await ready(tile("bot-notes"));
  click(dsh);
  const show = vi.fn();
  window.addEventListener("deepseek-pair-required", show);
  try {
    click("[data-extension-pair]");
    expect(show).toHaveBeenCalledOnce();
    expect(show.mock.calls[0][0]).not.toHaveProperty("detail");
    expect(fixture.leave).toHaveBeenCalledOnce();
    expect(fixture.api).toHaveBeenCalledTimes(1);
    expect(fixture.api.mock.calls[0][0]).toBe(service);
  } finally {
    window.removeEventListener("deepseek-pair-required", show);
  }
});

it("非管理用户、未保存会话和空列表不发出目录请求", () => {
  fixture.owner = false;
  render();
  expect(element.textContent).toContain("设备所有者");
  fixture.owner = true;
  render("", [{ ...bot, threadId: "new-chat-bot1" }]);
  render("", []);
  expect(element.textContent).toContain("打开对话");
  expect(fixture.api).not.toHaveBeenCalled();
});

it("使用实际扩展存储预览、绑定工作区、保存配置、填写命令表单，只有确认回执才能进入原生编辑器", async () => {
  render("/polish");
  await ready(tile("bot-writer"));
  expect(button(tile("bot-notes"))).toBeNull();
  click(tile("bot-writer"));
  click("[data-extension-workspace]");
  click(action("install"));
  await ready(confirm);
  expect((await store.read(ctx)).installed).toHaveLength(0);
  expect(element.querySelector("[data-extension-preview]")?.textContent).toContain("主助手 · 当前工作区");
  expect(element.querySelector("[data-extension-preview]")?.textContent).toContain("SHA-256");
  expect(requests[0]).toEqual({ revision: 0, action: { type: "install", id: "bot-writer", workspace: true } });
  click(confirm);
  await ready(action("enable"));
  expect((await store.read(ctx)).installed[0].scope).toEqual({ bot: bot.id, workspace: ctx.workspace });
  fill('[name="tone"]', "慎重");
  submit('[name="tone"]');
  await waitText("已保存设置");
  click('[data-extension-command="1"]');
  fill('[name="reader"]', "开发者");
  submit('[name="reader"]');
  await ready(confirm);
  expect(element.querySelector("[data-extension-preview]")?.textContent).toContain("开发者");
  expect(element.querySelector("[data-extension-preview]")?.textContent).toContain("慎重");
  expect(fixture.result).not.toHaveBeenCalled();
  click(confirm);
  await vi.waitFor(() => expect(fixture.result).toHaveBeenCalledWith(expect.objectContaining({ kind: "draft", command: 1 })));
  expect(fixture.dispatch).not.toHaveBeenCalled();
});

it("已安装项可以改绑、锁定、停用和二次确认卸载", async () => {
  await start("bot-notes");
  click(confirm);
  await ready(action("enable"));
  const select = element.querySelector("select")!;
  flushSync(() => { select.value = second.id; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await ready(tile("bot-notes"));
  click(tile("bot-notes"));
  expect(button("[data-extension-command]")).toBeNull();
  click(action("bind"));
  await waitText("已更新绑定");
  click(action("pin"));
  await waitText("已锁定版本");
  click(action("enable"));
  await waitText("已停用扩展");
  click(action("remove"));
  expect((await store.read(ctx)).installed[0]).toMatchObject({ enabled: false, pinned: true, scope: { bot: second.id } });
  click(action("remove-confirm"));
  await waitText("已卸载扩展");
  expect((await store.read(ctx)).installed).toHaveLength(0);
});

it("清单上传前拒绝未知字段，允许本地清单安装和版本回滚", async () => {
  render();
  await ready(action("import"));
  click(action("import"));
  fill("textarea", JSON.stringify({ ...plugin, script: "untrusted" }));
  click(action("import-preview"));
  expect(requests).toHaveLength(0);
  fill("textarea", JSON.stringify(plugin));
  click(action("import-preview"));
  await ready(confirm);
  expect(element.querySelector("[data-extension-preview]")?.textContent).toContain("原始文件");
  click(confirm);
  await ready(action("upgrade"));
  click(action("upgrade"));
  fill("textarea", JSON.stringify({ ...plugin, version: "1.1.0" }));
  click(action("import-preview"));
  await ready(confirm);
  expect(element.querySelector("[data-extension-preview]")?.textContent).toContain("1.0.0 → 1.1.0");
  click(confirm);
  await ready(action("rollback"));
  click(action("rollback"));
  await ready(confirm);
  expect(element.querySelector("[data-extension-preview]")?.textContent).toContain("解析后清单");
  expect((await store.read(ctx)).installed[0].plugin.version).toBe("1.1.0");
  click(confirm);
  await waitText("已保存「个人笔记」1.0.0");
  expect((await store.read(ctx)).installed[0].plugin.version).toBe("1.0.0");
});

it("自定义索引拒绝查询参数，下载时锁定名称、版本和摘要", async () => {
  const raw = JSON.stringify(plugin);
  const bytes = new TextEncoder().encode(raw);
  const digest = await sha256(bytes);
  const { id, name, description, version, author } = plugin;
  const data = { format: 1, plugins: [{ id, name, description, version, author, file: "release.json", bytes: bytes.length, sha256: digest }] };
  request.mockImplementation(async url => new Response(url === index ? JSON.stringify(data) : raw));
  render();
  await ready(action("sources"));
  click(action("sources"));
  const field = 'input[type="url"]';
  fill(field, index + "?page=1");
  submit(field);
  expect(requests).toHaveLength(0);
  fill(field, index);
  submit(field);
  await ready(action("catalog"));
  click(action("catalog"));
  await ready(tile(id));
  click(tile(id));
  await ready(confirm);
  expect(requests.at(-1)?.action).toMatchObject({ type: "download", index, id, version, sha256: digest });
  expect(element.querySelector("[data-extension-preview]")?.textContent).toContain(digest);
  click(confirm);
  await ready(action("upgrade"));
  expect((await store.read(ctx)).installed[0].source).toEqual({ index, sha256: digest });
});

it("更换服务后禁止向另一台设备发送旧确认值", async () => {
  await start("bot-notes");
  setRelayLink({ fetch: vi.fn(), close: vi.fn() });
  click(confirm);
  expect(element.textContent).toContain("已切换设备");
  expect(requests).toHaveLength(1);
  expect((await store.read(ctx)).installed).toHaveLength(0);
});

it("新会话不会接收上一条会话延迟返回的安装预览", async () => {
  render();
  await ready(tile("bot-notes"));
  click(tile("bot-notes"));
  let finish!: (value: unknown) => void;
  fixture.api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  click(action("install"));
  const signal = fixture.api.mock.lastCall?.[1].signal as AbortSignal;
  render("", [{ ...bot, threadId: "chat2" }]);
  expect(signal.aborted).toBe(true);
  finish(await store.submit(ctx, { revision: 0, action: { type: "install", id: "bot-notes" } }));
  await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledTimes(3));
  expect(button(confirm)).toBeNull();
});

it("斜线菜单定位到正确的扩展和表单，不会直接提交命令", async () => {
  const { preview } = await store.submit(ctx, { revision: 0, action: { type: "install", id: "bot-writer" } });
  const { snapshot } = await store.submit(ctx, { revision: 0, action: { type: "confirm", token: preview!.token } });
  fixture.shortcut = pluginCommands(snapshot, extensionContext(null, bot.id, bot.threadId)).find(item => item.id === "polish")!.target;
  render();
  await ready('[data-extension-command="1"]');
  expect(element.querySelector('[name="reader"]')).not.toBeNull();
  expect(requests).toHaveLength(0);
});

it("官方市场包用宿主提供的固定版本预览，安装后不显示手填升级", async () => {
  const name = "@deepseek-ai/dsh-subagent-codex";
  const spec = name + "@1.2.3";
  const row: DshBundle = {
    name, installed: false, enabled: false, editable: false, official: true, removable: false, source: "native",
    installSpec: spec, overrides: [], rows: [],
  };
  const state: DshBundles = { ready: true, sessionId: "s", workspace: "项目", runtime: "1.0", profile: "web", bundles: [row] };
  render();
  await ready(tile("bot-notes"));
  fixture.api.mockResolvedValueOnce(state).mockResolvedValueOnce({ ...state, preview: {
    name, version: "1.2.3", sha256: "d".repeat(64), bytes: 95, source: "npm", permissions: ["可运行代码"], patch: [], confirmation: "one",
  } }).mockResolvedValueOnce({ ...state, bundles: [{ ...row, installed: true, editable: true, removable: true, version: "1.2.3" }] });
  click(dsh);
  await ready(tile(name));
  const reads = fixture.api.mock.calls.length;
  click(tile(name));
  expect(fixture.api).toHaveBeenCalledTimes(reads);
  expect(element.textContent).toContain("可选的 DSH 原生子智能体");
  click('[data-bundle-action="official"]');
  await ready('[data-bundle-action="install"]');
  expect(JSON.parse(fixture.api.mock.lastCall?.[1].body)).toEqual({ action: "inspect", sessionId: "s", spec });
  expect(element.textContent).toContain("使用独立的原生模型设置");
  expect(element.textContent).toContain("直接选择 Codex、Claude 或 DSH");
  click('[data-bundle-action="install"]');
  await ready('[data-bundle-action="enable"]');
  expect(button('[data-bundle-action="upgrade"]')).toBeNull();
});

it("DSH 先检查精确版本，再确认安装，启用、停用、回滚及卸载均单独确认", async () => {
  const name = "@example/notes";
  const sha = "a".repeat(64);
  const sessionId = "dsh-session";
  const state: DshBundles = { ready: true, sessionId, workspace: "项目", runtime: "1.0", profile: "web", bundles: [] };
  const row: DshBundle = {
    name, installed: true, enabled: false, editable: true, official: false, removable: true, version: "2.0.0", previous: "1.0.0",
    sha256: sha, source: "npm", overrides: [], rows: [],
  };
  const writes: DshBundleAction[] = [];
  const original = fixture.api.getMockImplementation()!;
  fixture.api.mockImplementation(async (path: string, init: RequestInit) => {
    if (path !== native) return original(path, init);
    if (!init.body) return state;
    const value: DshBundleAction = JSON.parse(String(init.body));
    writes.push(value);
    switch (value.action) {
      case "inspect":
        return { ...state, preview: {
          name, version: row.version!, sha256: sha, bytes: 84, source: "npm", permissions: ["可运行代码"],
          patch: ["配置"], confirmation: "opaque-confirmation",
        } };
      case "install": state.bundles = [row]; break;
      case "enable": state.bundles = [{ ...row, enabled: true }]; break;
      case "disable": state.bundles = [row]; break;
      case "rollback": state.bundles = [{ ...row, version: row.previous }]; break;
      case "remove": state.bundles = []; break;
    }
    return { ...state };
  });
  render();
  click(dsh);
  const nativeAction = (name: string) => '[data-bundle-action="' + name + '"]';
  await waitText("使用 npm 包名");
  fill('input[aria-label="原生包及版本"]', name + "@2.0.0");
  submit('input[aria-label="原生包及版本"]');
  await ready(nativeAction("install"));
  expect(writes).toEqual([{ action: "inspect", sessionId, spec: name + "@2.0.0" }]);
  expect(element.textContent).toContain(sha);
  expect(element.textContent).not.toContain("opaque-confirmation");
  click(nativeAction("install"));
  await ready(nativeAction("enable"));
  expect(writes[1]).toEqual({ action: "install", sessionId, approved: true, confirmation: "opaque-confirmation", sha256: sha });
  for (const change of ["enable", "disable", "rollback", "remove"]) {
    await ready(nativeAction(change));
    const count = writes.length;
    click(nativeAction(change));
    expect(writes).toHaveLength(count);
    click('[data-bundle-confirm="' + change + '"]');
    await vi.waitFor(() => expect(writes.at(-1)).toMatchObject({ action: change, approved: true, sessionId, name }));
  }
  await waitText("已卸载原生包");
});

it("原生会话过期后丢弃确认界面，错误信息不暴露宿主返回的地址", async () => {
  render();
  await ready(tile("bot-notes"));
  fixture.api.mockResolvedValueOnce({ ready: true, sessionId: "s", runtime: "1.0", profile: "web", bundles: [{
    name: "mod", installed: true, enabled: false, version: "1.0.0", source: "builtin", editable: true, rows: [], overrides: [],
  }] });
  click(dsh);
  await ready(tile("mod"));
  click(tile("mod"));
  click('[data-bundle-action="enable"]');
  fixture.api.mockRejectedValueOnce(Object.assign(new Error("https://example.org/private"), { status: 409 }));
  click('[data-bundle-confirm="enable"]');
  await waitText("状态已变化");
  expect(element.textContent).not.toContain("private");
  expect(button("[data-bundle-confirm]")).toBeNull();
});
