// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";

const f = vi.hoisted(() => ({
  instances: [] as InstanceInfo[], dispatch: vi.fn(), api: vi.fn(), refresh: vi.fn(),
}));
vi.mock("@/state/store", () => ({
  api: f.api,
  useStore: () => ({ state: { instances: f.instances, config: { features: { promotions: true } }, bots: [] }, dispatch: f.dispatch, refreshInstances: f.refresh }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn(), emailGateDone: () => false }));
vi.mock("@/lib/default-bot", async (original) => ({ ...(await original<typeof import("@/lib/default-bot")>()), useViewerEmail: () => null }));
const { ConnectAi, ConnectAiDialog } = await import("./ConnectAi");
const { useWelcomeAi } = await import("./welcome-ai");

function FirstScreenAi({ hosted = false }: { hosted?: boolean }) {
  return createElement(ConnectAi, { hosted, tested: useWelcomeAi(f.instances, !hosted) });
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const engine = (instanceId: string, driverKind: string, displayName: string, ready: boolean): InstanceInfo => ({
  instanceId, driverKind, displayName, install: { docsUrl: "https://example.test" },
  snapshot: { state: ready ? "available" : "unavailable", authenticated: ready }, models: { default: "m", options: [] },
});
const official = (ready: boolean): InstanceInfo => ({ ...engine("deepseekOfficial", "deepseekOfficial", "DeepSeek 官方", ready), access: "api" });
let host: HTMLDivElement, root: Root;
const text = () => host.textContent ?? "";
const show = async (extra: { hosted?: boolean } = {}) => {
  await act(async () => { root.render(createElement(FirstScreenAi, extra)); });
};
const refresh = async () => {
  const button = [...host.querySelectorAll("button")].find((node) => node.textContent === "Check again")!;
  await act(async () => { button.click(); });
};

beforeEach(() => {
  setLocale("en");
  f.instances = [official(false), engine("grokBuild", "grokBuild", "Grok Build", false),
    engine("claude", "claudeAgent", "Claude", false), engine("codex", "codex", "Codex", false)];
  f.dispatch.mockReset();
  f.api.mockReset();
  f.refresh.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("ogb", undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("连接模型", () => {
  it("只提供一次官方密钥和原生自定义厂商表单，保留原配置里的其他实例", async () => {
    f.instances.push(engine("opencodeGo", "opencodeGo", "OpenCode", false), engine("modelgo", "modelgo", "ModelGo", false));
    await show();
    expect(host.querySelectorAll("[data-deepseek-key]")).toHaveLength(1);
    expect(host.querySelector("[data-api-keys-other]")).not.toBeNull();
    expect(host.querySelectorAll("[data-ai-recommended]")).toHaveLength(1);
    expect(host.querySelector("[data-ai-recommended]")?.getAttribute("data-ai-recommended")).toBe("deepseekOfficial");
    expect(host.querySelector("[data-sign-in], [data-engine-setup], [data-modelgo-option], a[href]")).toBeNull();
    expect(text()).not.toMatch(/OpenCode|Grok Build|ModelGo|Claude|Codex|ChatGPT|Gemini/);
    expect(f.instances).toHaveLength(6);
    expect(f.api).not.toHaveBeenCalled();
  });

  it("模型就绪时直接读取已有状态，不向厂商发送测试消息", async () => {
    f.instances = [engine("claude", "claudeAgent", "Claude", true), official(true)];
    await show();
    expect(host.querySelector("[data-ai-connected]")?.textContent).toContain("DeepSeek");
    expect(host.querySelector("[data-deepseek-key]")).toBeNull();
    expect(f.api).not.toHaveBeenCalled();
    expect(f.refresh).not.toHaveBeenCalled();
    await refresh();
    expect(f.refresh).toHaveBeenCalledExactlyOnceWith({ reportErrors: true });
    expect(f.api).not.toHaveBeenCalled();
  });

  it("保留失败提示与刷新重试，隐藏厂商原始报错", async () => {
    f.instances = [{ ...official(true), aiTest: "failed", aiTestError: "upstream detail" }];
    await show();
    expect(host.querySelector("[data-ai-silent]")).not.toBeNull();
    expect(text()).not.toContain("upstream detail");
    expect(host.querySelector("[data-deepseek-key]")).not.toBeNull();
    f.instances = [official(false)];
    // 模拟父组件收到新的实例快照。子组件的刷新状态不能替换上一次的 tested 属性。
    await show();
    expect(host.querySelector("[data-ai-silent]")).toBeNull();
    f.refresh.mockRejectedValueOnce(new Error("private error"));
    await refresh();
    expect(text()).toContain("Couldn't check your AI connections");
    expect(text()).not.toContain("private error");
    expect(host.querySelector("[data-api-keys-other]")).not.toBeNull();
    await refresh();
    expect(host.querySelector("[data-ai-silent]")).toBeNull();
    expect(f.refresh).toHaveBeenCalledTimes(2);
    expect(f.api).not.toHaveBeenCalled();
  });

  it("过期的登录状态、只有工作引擎或空目录都不算已连接聊天渠道", async () => {
    const waiting = { ...official(true), models: { default: "", options: [] } };
    for (const item of [waiting, { ...official(true), snapshot: { state: "available" as const, authenticated: false } },
      engine("claude", "claudeAgent", "Claude", true), engine("deepseek", "deepseekAgent", "DSH", true)]) {
      f.instances = [item];
      await show();
      expect(host.querySelector("[data-ai-connected]")).toBeNull();
      expect(host.querySelector("[data-deepseek-key]")).not.toBeNull();
    }
    expect(f.api).not.toHaveBeenCalled();
  });

  it("受管工作区不接受个人密钥和新增自定义厂商", async () => {
    await show({ hosted: true });
    expect(host.querySelector("[data-deepseek-key], [data-api-keys-other]")).toBeNull();
    expect(text()).toContain("管理员");
  });

  it("以弹窗打开，仅 Esc 和点击遮罩关闭", async () => {
    const onClose = vi.fn();
    await act(async () => { root.render(createElement(ConnectAiDialog, { tested: null, onClose })); });
    const dialog = host.querySelector<HTMLElement>("[data-connect-ai]")!;
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.querySelector("h2")?.textContent).toBe("Connect an AI");
    expect(dialog.querySelector("[data-deepseek-key]")).not.toBeNull();
    await act(async () => { dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(onClose).toHaveBeenCalledOnce();
    await act(async () => { dialog.parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(onClose).toHaveBeenCalledTimes(2);
    await act(async () => { dialog.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
