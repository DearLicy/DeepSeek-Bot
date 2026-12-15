// @vitest-environment happy-dom
// The first run: straight into MausBot's chat, unless no AI works yet, when one screen asks for one first. What it saves,
// where it lands, and that someone new gets no What's new.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { introStaged, stageIntro } from "@/lib/default-bot";
import { setLocale } from "@/lib/i18n";
import { WHATS_NEW_COVERS, WHATS_NEW_NOTICE } from "@/lib/notices";
import { EMPTY_ONBOARDING, MET_CHIEF_HINT, WELCOME_VERSION } from "@/lib/onboarding";
import { setRelayLink } from "@/lib/relay-server";
import type { InstanceInfo } from "@/state/store";

const f = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: vi.fn(), api: vi.fn(), onDone: vi.fn(), track: vi.fn(),
  checks: [] as string[], usageData: vi.fn() }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: f.state, dispatch: f.dispatch }), api: f.api }));
vi.mock("@/state/api", () => ({ api: f.api }));
vi.mock("@/lib/analytics", () => ({ track: f.track, setEmailGateDone: vi.fn(), emailGateDone: () => false, setAnalyticsEnabled: f.usageData }));
vi.mock("@/components/Avatar", () => ({ BotAvatar: () => null, MausAvatar: () => null }));
vi.mock("@/components/EngineSetup", async (original) => {
  const { createElement: h } = await import("react");
  return { ...(await original<typeof import("@/components/EngineSetup")>()),
    EngineSetup: ({ instance }: { instance: InstanceInfo }) => h("div", { "data-engine-setup": instance.instanceId }) };
});
vi.mock("@/lib/default-bot", async (original) => ({ ...(await original<typeof import("@/lib/default-bot")>()), useViewerEmail: () => null }));
const { WelcomeFlow } = await import("./WelcomeFlow");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const claude = (ready: boolean, aiTest?: InstanceInfo["aiTest"]): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", install: { docsUrl: "https://example.test" },
  snapshot: { state: ready ? "available" : "unavailable", authenticated: ready }, models: { default: "m", options: [] }, ...(aiTest ? { aiTest } : {}),
});
const freeOpenCode: InstanceInfo = {
  instanceId: "opencodeGo", driverKind: "opencodeGo", displayName: "OpenCode", install: { docsUrl: "https://example.test" },
  snapshot: { state: "available", authenticated: true, freeFallback: true }, models: { default: "opencode/big-pickle", options: [] }, aiTest: "passed",
};
const official = (ready = true): InstanceInfo => ({
  instanceId: "deepseekOfficial", driverKind: "deepseekOfficial", displayName: "DeepSeek 官方", access: "api",
  snapshot: { state: ready ? "available" : "unavailable", authenticated: ready }, models: { default: "deepseek-flash", options: [] },
});
const demoKey = "official-fixture";
const selection = { instanceId: "deepseekOfficial", model: "deepseek-flash" };
const signIn = (): InstanceInfo => ({ ...claude(false), snapshot: { state: "available", authenticated: false }, authentication: { method: "paste-code" } } as InstanceInfo);
const maus = { id: "maus", threadId: "t", name: "MausBot", title: "", description: "", notifications: true, color: "chrome", unread: false,
  modelSelection: { instanceId: "claude", model: "m" }, messages: [], defaultBot: {}, chiefOfStaff: true };
const whatsNew = [WHATS_NEW_NOTICE, ...WHATS_NEW_COVERS];

let host: HTMLDivElement, root: Root;
const text = () => host.textContent ?? "";
const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent === label);
const press = async (label: string) => { await act(async () => { button(label)!.click(); }); };
const key = async (name: string) => {
  const screen = host.querySelector<HTMLElement>("[data-welcome]")!;
  await act(async () => { screen.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })); });
};
const show = async (extra: Record<string, unknown> = {}) => {
  await act(async () => { root.render(createElement(WelcomeFlow, { onDone: f.onDone, ...extra })); });
};
const saved = () => f.api.mock.calls.filter(([path, init]) => path === "/api/config" && init?.method === "PUT").map(([, init]) => JSON.parse(init.body));
const completed = () => f.track.mock.calls.filter(([event]) => event === "onboarding_completed").map(([, props]) => props);

beforeEach(() => {
  setLocale("en");
  localStorage.clear();
  sessionStorage.clear();
  f.dispatch.mockReset();
  f.onDone.mockReset();
  f.track.mockReset();
  f.api.mockReset();
  f.usageData.mockReset();
  f.checks = [];
  f.api.mockImplementation(async (path: string, init?: { body?: string }) => {
    if (path.endsWith("/check")) { f.checks.push(path); return { ok: true }; }
    return path === "/api/instances" ? { instances: f.state.instances } : JSON.parse(init?.body ?? "{}");
  });
  f.state = { instances: [claude(true)], config: { onboarding: EMPTY_ONBOARDING, profile: { name: "" } }, bots: [maus], groups: [], hydrated: true, cloudAdd: null };
  stageIntro(null);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setRelayLink(null);
  vi.unstubAllGlobals();
});

describe("a new install with an AI working", () => {
  it("lands straight in MausBot's chat: no screens, no test message, the greeting arriving part by part", async () => {
    await show();
    for (const gone of ["Meet DeepSeek Bot", "Next", "Introducing your Chief of Staff", "Create Chief of Staff", "Hand off any task"]) expect(text()).not.toContain(gone);
    expect(host.querySelector("h1, [role=dialog], [data-demo-composer]")).toBeNull();
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
    expect(f.dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: "maus", patch: { welcomed: true } });
    expect(introStaged("maus"), "its first messages arrive one at a time").toBe(true);
    expect(f.checks, "nothing is sent to the AI").toEqual([]);
    expect(completed()).toEqual([{ reason: "completed", at: "chat", replay: false }]);
    await act(async () => {});
    expect(saved()).toEqual([{ onboarding: expect.objectContaining({ version: WELCOME_VERSION, hintsSeen: [MET_CHIEF_HINT, ...whatsNew] }) }]);
  });

  it("makes MausBot the Chief where there is none, and puts it back in the sidebar", async () => {
    f.state = { ...f.state, bots: [{ ...maus, chiefOfStaff: false, sidebarHidden: true }] };
    await show();
    expect(f.dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: "maus", patch: { welcomed: true, sidebarHidden: false, chiefOfStaff: true } });
  });

  it("waits for the bots, the AIs and who is signed in before it decides anything", async () => {
    f.state = { ...f.state, hydrated: false };
    await show();
    f.state = { ...f.state, hydrated: true, instances: [] };
    await show();
    expect(f.onDone).not.toHaveBeenCalled();
    expect(host.querySelector("[data-welcome]")?.getAttribute("data-welcome"), "an empty cover while it waits").toBe("waiting");
    f.state = { ...f.state, instances: [claude(true)] };
    await show();
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
  });

  it("opens the chat that is there where MausBot met the person already, another bot is the Chief, or there is no MausBot", async () => {
    for (const bots of [[{ ...maus, welcomed: true }], [{ ...maus, chiefOfStaff: false }, { ...maus, id: "research", defaultBot: undefined, chiefOfStaff: true }], []]) {
      f.onDone.mockReset();
      f.dispatch.mockReset();
      f.state = { ...f.state, bots };
      await act(async () => root.unmount());
      root = createRoot(host);
      await show();
      expect(f.onDone).toHaveBeenCalledExactlyOnceWith(null);
      expect(f.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "updateBot" }));
    }
  });
});

describe("What's new", () => {
  it("counts as seen for someone new, here, in this browser and on this desktop: the first reply is theirs", async () => {
    const seen = vi.fn(async (_id: string) => {});
    vi.stubGlobal("ogb", { remoteClient: { active: false }, desktopNotices: { seen } });
    await show();
    await act(async () => {});
    expect(saved()[0].onboarding.hintsSeen).toEqual([MET_CHIEF_HINT, ...whatsNew]);
    expect(whatsNew.map((id) => localStorage.getItem(id))).toEqual(whatsNew.map(() => "1"));
    expect(seen.mock.calls.map(([id]) => id)).toEqual(whatsNew);
  });

  it("stays for someone who used an earlier version: a welcome finished before, or a reply had already", async () => {
    f.state = { ...f.state, config: { onboarding: { ...EMPTY_ONBOARDING, completedAt: "2026-09-01T00:00:00.000Z", version: WELCOME_VERSION - 1 } } };
    await show();
    await act(async () => {});
    expect(saved()[0].onboarding.hintsSeen).toEqual([MET_CHIEF_HINT]);
    expect(localStorage.getItem(WHATS_NEW_NOTICE)).toBeNull();

    f.api.mockClear();
    f.state = { ...f.state, config: { onboarding: EMPTY_ONBOARDING }, bots: [{ ...maus, tasks: [{ threadId: "t", title: "", createdAt: 1, usage: { turns: 2 } }] }] };
    await act(async () => root.unmount());
    root = createRoot(host);
    await show();
    await act(async () => {});
    expect(saved()[0].onboarding.hintsSeen).toEqual([MET_CHIEF_HINT]);
    expect(localStorage.getItem(WHATS_NEW_NOTICE)).toBeNull();
  });
});

describe("the usage-data box", () => {
  const box = () => host.querySelector<HTMLInputElement>("[data-welcome-usage-data]");
  const privacy = () => saved().filter((patch) => patch.privacy).map((patch) => patch.privacy);

  it("keeps sharing off until the user chooses it and links to the privacy docs", async () => {
    f.state = { ...f.state, instances: [signIn()] };
    await show();
    expect(box()?.checked).toBe(false);
    await act(async () => { box()!.click(); });
    expect(box()?.checked).toBe(true);
    expect(box()!.closest("label")!.querySelector("a")?.getAttribute("href")).toBe("https://github.com/DearLicy/DeepSeek-Bot/blob/main/docs/analytics.md");
    await press("Set up later");
    expect(f.usageData).toHaveBeenCalledExactlyOnceWith(true);
    expect(privacy()).toEqual([{ usageData: true }]);
  });

  it("unticked, keeps it off, here and on the server", async () => {
    f.state = { ...f.state, instances: [signIn()] };
    await show();
    expect(box()?.checked).toBe(false);
    await press("Set up later");
    expect(f.usageData).toHaveBeenCalledExactlyOnceWith(false);
    expect(privacy()).toEqual([{ usageData: false }]);
  });

  it("starts unticked where usage data was turned off before, so showing the welcome again never turns it back on", async () => {
    await (await import("@/lib/usage-data")).setLocalUsageChoice(false);
    f.state = { ...f.state, instances: [signIn()] };
    await show();
    expect(box()?.checked).toBe(false);
    await press("Set up later");
    expect(f.usageData).toHaveBeenCalledExactlyOnceWith(false);
    await (await import("@/lib/usage-data")).setLocalUsageChoice(true);
  });

  it("is not shown when no screen is: the choice kept stands", async () => {
    await (await import("@/lib/usage-data")).setLocalUsageChoice(false);
    await show();
    expect(box()).toBeNull();
    expect(localStorage.getItem("omb-analytics-opt-out")).toBe("1");
    expect(privacy()).toEqual([]);
    await (await import("@/lib/usage-data")).setLocalUsageChoice(true);
  });
});

describe("with no AI working yet", () => {
  it("只有一个官方密钥输入框，保留其他渠道与稍后设置", async () => {
    f.state = { ...f.state, instances: [signIn()] };
    await show();
    expect(host.querySelector("h1")?.textContent).toBe("Welcome to DeepSeek Bot");
    expect(text()).toContain("Connect an AI to start.");
    expect(host.querySelector("[data-demo-composer]")).toBeNull();
    expect(button("Next")).toBeUndefined();
    expect(button("Sign in with Claude")).toBeUndefined();
    expect(button("Connect DeepSeek")).toBeDefined();
    expect(host.querySelector<HTMLInputElement>("[data-deepseek-key]")?.type).toBe("password");
    expect(button("Other ways to connect")).toBeDefined();
    expect(host.querySelector("[data-engine-setup]"), "no setup card on the screen itself").toBeNull();
    expect(f.onDone).not.toHaveBeenCalled();
    expect(f.track).toHaveBeenCalledWith("onboarding_step", { step: "meet", replay: false });
  });

  it("Set up later lands in MausBot's chat as well", async () => {
    f.state = { ...f.state, instances: [signIn()] };
    await show();
    await press("Set up later");
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
    expect(introStaged("maus")).toBe(true);
    expect(completed()).toEqual([{ reason: "skipped", at: "meet", replay: false }]);
  });

  const submit = async () => {
    const form = host.querySelector<HTMLFormElement>("[data-deepseek-connect]")!;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  };
  const submitKey = async (value = demoKey) => {
    host.querySelector<HTMLInputElement>("[data-deepseek-key]")!.value = value;
    await submit();
  };
  const writes = () => f.api.mock.calls.filter(([path, init]) => path === "/api/config" && init?.method === "PATCH").map(([, init]) => JSON.parse(init.body));
  const start = async () => {
    f.state = { ...f.state, instances: [freeOpenCode, claude(true, "failed"), official(false)] };
    await show();
    f.api.mockImplementation(async (path: string) => {
      if (path === "/api/keys/test") return { ok: true, models: ["deepseek-v4-pro", "deepseek-flash"] };
      if (path === "/api/instances?fresh=1") return { instances: [official()] };
      if (path === "/api/config") return { deepseek: { configured: true } };
      throw new Error("未知请求");
    });
  };

  it("原生配置保存后选择官方目录，既不安装引擎也不自动测试对话", async () => {
    await start();
    expect(text()).not.toMatch(/OpenCode|ChatGPT|Claude/);
    await submitKey('  "' + demoKey + '"  ');
    expect(f.api.mock.calls.slice(0, 3).map(([path]) => path)).toEqual(["/api/keys/test", "/api/config", "/api/instances?fresh=1"]);
    expect(JSON.parse(f.api.mock.calls[0]![1].body)).toEqual({ provider: "deepseek", key: demoKey });
    expect(writes()).toEqual([{ deepseek: { key: demoKey }, defaultModelSelection: selection }]);
    expect(f.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "instances", instances: [official()] }));
    expect(f.dispatch).toHaveBeenCalledWith({ type: "setModel", botId: "maus", selection });
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
    expect(completed()).toEqual([{ reason: "completed", at: "meet", replay: false }]);
    expect(f.api.mock.calls.some(([path]) => /\/(?:check|install|messages)$/.test(path))).toBe(false);
    expect(JSON.stringify([f.dispatch.mock.calls, f.track.mock.calls, text()])).not.toContain(demoKey);
    for (const storage of [localStorage, sessionStorage]) {
      for (let i = 0; i < storage.length; i++) expect(storage.getItem(storage.key(i)!)).not.toContain(demoKey);
    }
  });

  it("桌面凭据进入加密槽，配置请求仅含模型选择", async () => {
    const setCredential = vi.fn(async () => ({ deepseek: { configured: true } }));
    vi.stubGlobal("ogb", { setCredential });
    await start();
    await submitKey();
    expect(setCredential).toHaveBeenCalledExactlyOnceWith("deepseekApiKey", demoKey);
    expect(writes()).toEqual([{ defaultModelSelection: selection }]);
    expect(f.onDone).toHaveBeenCalledOnce();
  });

  it("连接其他宿主的桌面不在本机保留远程凭据", async () => {
    const setCredential = vi.fn();
    vi.stubGlobal("ogb", { remoteClient: { active: true }, setCredential });
    await start();
    await submitKey();
    expect(setCredential).not.toHaveBeenCalled();
    expect(writes()).toEqual([{ deepseek: { key: demoKey }, defaultModelSelection: selection }]);
  });

  it("校验期间切换宿主会清空密钥，禁止向新宿主提交旧密钥", async () => {
    await start();
    f.api.mockImplementationOnce(async () => {
      setRelayLink({ fetch: vi.fn(), close: vi.fn() });
      return { ok: true, models: [selection.model] };
    });
    await submitKey();
    expect(writes()).toEqual([]);
    expect(host.querySelector<HTMLInputElement>("[data-deepseek-key]")?.value).toBe("");
    expect(text()).toContain("已切换连接");
    expect(f.onDone).not.toHaveBeenCalled();
  });

  it("未通过官方模型目录校验时不改变原有配置，不显示原始错误或密钥", async () => {
    await start();
    for (const invalid of ["", "a b", "x".repeat(513), "sk-ant-fixture"]) await submitKey(invalid);
    expect(f.api).not.toHaveBeenCalled();
    f.api.mockResolvedValueOnce({ ok: false, reason: "rejected", error: demoKey });
    await submitKey();
    expect(host.querySelector("[role=alert]")?.textContent).toBe("The provider rejected this key.");
    f.api.mockResolvedValueOnce({ ok: true, models: ["", "a?key=b", 42] });
    await submitKey();
    expect(text()).toContain("没有找到可用的 DeepSeek 模型");
    f.api.mockRejectedValueOnce(new Error(demoKey));
    await submitKey();
    expect(text()).not.toContain(demoKey);
    expect(writes()).toEqual([]);
    expect(f.onDone).not.toHaveBeenCalled();
  });

  it("官方首选模型不在目录时只使用实际返回的模型", async () => {
    await start();
    f.api.mockResolvedValueOnce({ ok: true, models: ["deepseek-v4-pro"] });
    await submitKey();
    expect(writes()[0].defaultModelSelection.model).toBe("deepseek-v4-pro");
  });

  it("拒绝重复提交，离开页面后旧验证结果不能发起保存", async () => {
    await start();
    let answer!: (value: object) => void;
    f.api.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await submitKey();
    await submitKey();
    expect(f.api.mock.calls.filter(([path]) => path === "/api/keys/test")).toHaveLength(1);
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => { answer({ ok: true, models: [selection.model] }); });
    expect(writes()).toEqual([]);
    expect(f.onDone).not.toHaveBeenCalled();
  });

  it("保存后的刷新失败可以原地重试，没有第二次密钥提交", async () => {
    await start();
    f.api.mockResolvedValueOnce({ ok: true, models: [selection.model] })
      .mockResolvedValueOnce({ deepseek: { configured: true } }).mockRejectedValueOnce(new Error("offline"));
    await submitKey();
    expect(host.querySelector("[data-deepseek-key]")).toBeNull();
    expect(f.onDone).not.toHaveBeenCalled();
    expect(button("Check again")).toBeDefined();
    await submit();
    expect(writes()).toHaveLength(1);
    expect(f.api.mock.calls.filter(([path]) => path === "/api/keys/test")).toHaveLength(1);
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
  });

  it("桌面先收到实例就绪事件也需等待默认模型保存，失败后仅重试模型选择", async () => {
    const setCredential = vi.fn(async () => ({ deepseek: { configured: true } }));
    vi.stubGlobal("ogb", { setCredential });
    await start();
    let rejectDefault!: (error: Error) => void;
    f.api.mockResolvedValueOnce({ ok: true, models: [selection.model] })
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectDefault = reject; }));
    await submitKey();
    f.state = { ...f.state, instances: [official()] };
    await show();
    expect(f.onDone).not.toHaveBeenCalled();
    await act(async () => { rejectDefault(new Error("offline")); });
    expect(f.onDone).not.toHaveBeenCalled();
    expect(host.querySelector("[role=alert]")?.textContent).toContain("密钥已保存");
    await submit();
    expect(setCredential).toHaveBeenCalledOnce();
    expect(writes()).toEqual([{ defaultModelSelection: selection }, { defaultModelSelection: selection }]);
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
  });

  it("自定义厂商可在同一界面连接，实例就绪后不试发消息", async () => {
    await start();
    await press("Other ways to connect");
    expect(host.querySelector("[data-connect-ai] [data-api-keys-other]")).not.toBeNull();
    expect(host.querySelector("[data-connect-ai] [data-deepseek-key]")).toBeNull();
    f.state = { ...f.state, instances: [{ ...official(), instanceId: "local", driverKind: "openai-compat", access: "custom" }] };
    await show();
    expect(f.api.mock.calls.some(([path]) => path.endsWith("/check"))).toBe(false);
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
  });

  it("回车定位输入框，Esc 优先关闭弹窗，再次按下才稍后设置", async () => {
    f.state = { ...f.state, instances: [claude(false)] };
    await show();
    await key("Enter");
    expect(document.activeElement).toBe(host.querySelector("[data-deepseek-key]"));
    await press("Other ways to connect");
    await act(async () => { host.querySelector("[data-connect-ai]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(f.onDone).not.toHaveBeenCalled();
    await key("Escape");
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
  });
});

describe("a hosted place's admin", () => {
  it("goes straight to the team's chat: the organization provides the AI and the Chief, and nothing is tested", async () => {
    f.state = { ...f.state, instances: [] };
    await show({ hosted: true });
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith(null);
    expect(f.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "updateBot" }));
    expect(f.checks).toEqual([]);
  });
});
