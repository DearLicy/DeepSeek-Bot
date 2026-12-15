// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { BotEditorStore, initialState, type Bot, type InstanceInfo } from "@/state/store";
import { requestKeyFocus } from "./keys/key-focus";
import { EnginesSettings } from "./EnginesSettings";
import { ModelPicker } from "./ModelPicker";
import { SettingsLook } from "./SettingsPrimitives";

const fx = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/api", async (original) => ({ ...await original<typeof import("@/state/api")>(), api: fx.api }));
vi.mock("@/lib/interface-mode", async (original) => ({ ...await original<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => true }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn(), emailGateDone: () => false }));

const channel = (instanceId: string, driverKind: string, displayName: string): InstanceInfo => ({
  instanceId, driverKind, displayName, access: "api",
  snapshot: { state: "available", authenticated: true }, models: { default: instanceId, options: [{ id: instanceId, label: displayName }] },
});
const official = channel("deepseekOfficial", "deepseekOfficial", "DeepSeek 官方");
const custom = channel("openai-compat-saved", "openai-compat", "我的厂商");
const others = [
  channel("claude", "claudeAgent", "历史账号"), channel("codex", "codex", "历史账号"),
  channel("openai", "openai-compat", "内置第三方渠道"), channel("openrouter", "openai-compat", "内置第三方渠道"),
  { ...channel("deepseek", "deepseekAgent", "旧引擎"), snapshot: { state: "unavailable" as const },
    install: { platform: "linux" as const, command: { linux: "npm install -g old-cli" } } },
];
const bot: Bot = {
  id: "engineer", threadId: "task", name: "工程师", title: "", description: "", color: "green",
  notifications: true, unread: false, messages: [], modelSelection: { instanceId: official.instanceId, model: official.models.default },
};
const status = (ready: string[] = ["dsh"], installing: string[] = []) => ({
  engines: ["codex", "dsh", "claude"].map((id) => ({ id, version: "1.0.0", installed: ready.includes(id), installing: installing.includes(id) })),
});
const path = "/api/work/engines";
let host: HTMLDivElement, root: Root;
const render = async (element: ReactNode = createElement(EnginesSettings, {})) => {
  const state = {
    ...initialState, instances: [official, custom, ...others], bots: [bot], selectedId: bot.id,
    config: { ...initialState.config, deepseek: { configured: true, last4: "1234" } } as NonNullable<typeof initialState.config>,
  };
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch: fx.dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
    children: createElement(SettingsLook.Provider, { value: true }, element),
  })));
};
const click = async (selector: string) => {
  const target = host.querySelector<HTMLButtonElement>(selector);
  expect(target, selector).not.toBeNull();
  await act(async () => target!.click());
};
const row = (id: string) => host.querySelector<HTMLElement>('[data-work-engine="' + id + '"]')!;
const install = (id: string) => click('[data-work-engine="' + id + '"] button');
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fx.api.mockReset().mockResolvedValue(status());
  fx.dispatch.mockReset();
  setLocale("zh");
  document.documentElement.dataset.reducedMotion = "true";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete document.documentElement.dataset.reducedMotion;
  vi.unstubAllGlobals();
});

describe("原生模型设置和工作引擎", () => {
  it("仅显示三个内置引擎，安装请求无需连接、登录和密钥", async () => {
    await render();
    expect(Array.from(host.querySelectorAll("[data-work-engine]"), (item) => item.getAttribute("data-work-engine"))).toEqual(["dsh", "codex", "claude"]);
    expect(host.textContent).not.toMatch(/历史账号|内置第三方渠道|旧引擎|Gemini|Bedrock|npm install/);
    expect(host.querySelector("input, a")).toBeNull();
    expect(row("dsh").textContent).toContain("已安装");
    expect(row("dsh").querySelector("button")).toBeNull();
    expect(row("codex").textContent).toContain("未安装");
    fx.api.mockResolvedValueOnce(status(["dsh", "codex"]));
    await install("codex");
    expect(fx.api).toHaveBeenLastCalledWith(path + "/codex/install", expect.objectContaining({ method: "POST", body: "{}" }));
    expect(row("codex").textContent).toContain("已安装");
    expect(row("claude").textContent).toContain("未安装");
  });

  it("取消安装后忽略迟到的成功回执", async () => {
    const delayed = Promise.withResolvers<ReturnType<typeof status>>();
    await render();
    fx.api.mockReturnValueOnce(delayed.promise);
    await install("claude");
    expect(row("claude").textContent).toContain("正在安装");
    await install("claude");
    expect(fx.api).toHaveBeenLastCalledWith(path + "/claude/cancel", expect.objectContaining({ method: "POST", body: "{}" }));
    expect(row("claude").textContent).toContain("未安装");
    await act(async () => delayed.resolve(status(["dsh", "claude"])));
    expect(row("claude").textContent).toContain("未安装");
  });

  it("两项安装分别更新，乱序的快照不会回退另一项的状态", async () => {
    const delayed = Promise.withResolvers<ReturnType<typeof status>>();
    await render();
    fx.api.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce(status(["dsh", "claude"]));
    await install("codex");
    await install("claude");
    await act(async () => delayed.resolve(status(["dsh", "codex"])));
    expect(row("claude").textContent).toContain("已安装");
    expect(row("codex").textContent).toContain("已安装");
  });

  it("重新进入后仍可取消安装，并能刷新其他窗口的安装进度", async () => {
    fx.api.mockResolvedValueOnce(status([], ["dsh"]));
    await render();
    expect(row("dsh").textContent).toContain("正在安装");
    await click('[aria-label="刷新工作引擎状态"]');
    expect(row("dsh").textContent).toContain("已安装");
  });

  it("不显示宿主原始错误，失败后可重试", async () => {
    await render();
    fx.api.mockRejectedValueOnce(new Error("敏感错误示例"));
    await install("codex");
    expect(row("codex").textContent).toContain("安装失败");
    expect(host.textContent).not.toContain("敏感错误示例");
    fx.api.mockResolvedValueOnce(status(["dsh", "codex"]));
    await install("codex");
    expect(row("codex").textContent).toContain("已安装");
    expect(row("codex").textContent).not.toContain("安装失败");
  });

  it("拒绝错误的引擎列表，刷新前不允许安装", async () => {
    fx.api.mockResolvedValueOnce({ engines: [{ id: "other", installed: false, installing: false, version: "1" }] });
    await render();
    expect(host.textContent).toContain("无法读取工作引擎状态");
    expect(row("codex").querySelector("button")?.disabled).toBe(true);
    await click('[aria-label="刷新工作引擎状态"]');
    expect(row("codex").querySelector("button")?.disabled).toBe(false);
  });

  it("沿用密钥和自定义厂商表单，官方密钥与旧 DSH 安装提示解耦", async () => {
    requestKeyFocus("deepseek");
    await render();
    expect(host.querySelector('[data-api-key-row="deepseek"] [data-key-replace]')).not.toBeNull();
    expect(host.querySelector("[data-key-engine-missing]")).toBeNull();
    expect(host.textContent).not.toContain("npm install");
    await click('[data-settings-disclosure="custom-models"] button');
    expect(host.querySelector("[data-api-keys-other]")).not.toBeNull();
    expect(host.textContent).toContain("我的厂商");
    expect(host.textContent).toContain("测试连接并拉取模型");
    expect(host.textContent).not.toContain("Gemini");
  });

  it("原模型菜单只列出官方和自定义渠道，忽略历史 CLI 与预置厂商", async () => {
    await render(createElement(ModelPicker, { bot }));
    await click('[data-tour="model"]');
    const menu = document.querySelector<HTMLElement>("[data-model-picker-content]")!;
    expect(menu).not.toBeNull();
    expect(menu.textContent).toContain("DeepSeek");
    expect(menu.textContent).not.toMatch(/历史账号|内置第三方渠道|旧引擎/);
    expect(menu.querySelector("[data-model-glm-setup]")).toBeNull();
    expect(menu.querySelector('[aria-label*="我的厂商"]')).not.toBeNull();
  });
});
