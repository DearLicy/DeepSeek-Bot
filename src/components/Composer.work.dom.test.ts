// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getDraft, getDraftAttachments, restoreComposerDraft } from "@/lib/drafts";
import { mentionPicksFor } from "@/lib/mention-picks";
import { setRelayLink } from "@/lib/relay-server";
import { newChatThreadId } from "@/state/new-chat";
import { initialState, type Bot, type InstanceInfo } from "@/state/store";
import { StoreRefContext } from "@/state/store-ref-context";
import { getWorkThread, saveWorkThread, type WorkEngineStatus, type WorkThread } from "@/state/work";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), owner: true }));
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  return { ...real, useStore: () => ({
    state: { ...real.initialState, selectedId: bot.id, bots: [bot], instances: [instance] }, dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.owner }));
vi.mock("@/lib/use-slash-skills", () => ({ useSlashSkills: () => [] }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

import { Composer } from "./Composer";

let bot: Bot;
let instance: InstanceInfo;
let thread: WorkThread;
let engines: WorkEngineStatus[];
let root: Root;
let container: HTMLDivElement;
let patchError = "";
let finishInstall: ((reply: Response) => void) | undefined;
const writes: Array<{ path: string; value: unknown }> = [];
const draft = () => `bot:${bot.id}:${bot.threadId}`;
const draftKeys = new Set<string>();
const render = () => {
  draftKeys.add(draft());
  flushSync(() => root.render(createElement(StoreRefContext.Provider, {
    value: { dispatch: fixture.dispatch, state: () => ({ ...initialState, selectedId: bot.id, bots: [bot], instances: [instance] }) },
  }, createElement(Composer, { key: bot.threadId, bot }))));
};
const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector);
const click = (selector: string) => {
  const element = button(selector);
  expect(element?.disabled).toBe(false);
  flushSync(() => element!.click());
};
const sent = () => fixture.dispatch.mock.calls.filter(([action]) => action.type === "send");
const input = () => container.querySelector<HTMLTextAreaElement>("textarea")!;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="会话模式"]');
const ready = () => vi.waitFor(() => expect(button("[data-work-save]")?.disabled).toBe(false));
const type = (text: string) => {
  flushSync(() => restoreComposerDraft(draft(), { text, attachments: [] }));
  input().setSelectionRange(text.length, text.length);
  flushSync(() => input().dispatchEvent(new KeyboardEvent("keyup", { key: "/", bubbles: true })));
};
const press = (target: Element, key: string) => flushSync(() =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));

beforeEach(() => {
  fixture.owner = true;
  fixture.dispatch.mockReset();
  writes.length = 0;
  patchError = "";
  finishInstall = undefined;
  bot = {
    id: "engineer", threadId: "project", name: "工程师", title: "", description: "", color: "blue",
    notifications: false, unread: false, busy: false, messages: [], modelSelection: { instanceId: "deepseekOfficial", model: "deepseek-v4-flash" },
  };
  instance = {
    instanceId: "deepseekOfficial", driverKind: "deepseekOfficial", displayName: "DeepSeek 官方",
    snapshot: { state: "available" }, models: { default: "deepseek-v4-flash", options: [{ id: "deepseek-v4-flash", label: "DeepSeek" }] },
  };
  thread = { mode: "chat", engine: "dsh", workspace: "/project", host: "测试设备", confirmed: false };
  engines = [
    { id: "dsh", installed: true, installing: false, version: "0.3.0-rc.2" },
    { id: "codex", installed: false, installing: false, version: "0.167.0" },
    { id: "claude", installed: true, installing: false, version: "2.1.347" },
  ];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/plugins/bots/engineer/threads/project") return Response.json({
      revision: 1, botId: bot.id, threadId: bot.threadId, available: ["notes"],
      installed: [{ enabled: true, plugin: {
        name: "文档助手", version: "1.0.0", id: "notes",
        commands: [{ slash: "quick-notes", label: "速记" }, { slash: "work", label: "不能遮蔽工作入口" }],
      } }],
    });
    if (init?.body && path.startsWith("/api/work/")) writes.push({ path, value: JSON.parse(String(init.body)) });
    if (path === "/api/work/engines/codex/install") {
      return new Promise<Response>((resolve) => { finishInstall = resolve; });
    }
    if (path.startsWith("/api/work/engines")) return Response.json({ engines });
    if (path.startsWith("/api/work/bots/")) {
      if (init?.method === "PATCH") {
        if (patchError) return Response.json({ error: patchError }, { status: 409 });
        thread = { ...thread, delegation: undefined, ...JSON.parse(String(init.body)) };
      }
      return Response.json(thread);
    }
    return Response.json({});
  }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  setRelayLink(null);
  container.remove();
  for (const key of draftKeys) {
    restoreComposerDraft(key, { text: "", attachments: [] });
    mentionPicksFor(key).clear();
  }
  draftKeys.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("扩展通过原命令菜单定位到预览，不覆盖工作指令或直接发送文本", async () => {
  render();
  type("/");
  await vi.waitFor(() => expect(container.textContent).toContain("/quick-notes"));
  expect(container.textContent).not.toContain("不能遮蔽工作入口");
  type("/quick-notes");
  const entry = '[data-command-index="0"]';
  await vi.waitFor(() => expect(button(entry)?.textContent).toContain("文档助手"));
  press(input(), "Enter");
  expect(fixture.dispatch).toHaveBeenCalledWith({
    type: "togglePlugins", open: true, surface: "extensions",
    pluginCommand: expect.objectContaining({ plugin: "notes", command: 0, version: "1.0.0", slash: "quick-notes" }),
  });
  expect(input().value).toBe("");
  expect(sent()).toHaveLength(0);
  expect(writes).toHaveLength(0);
});

it("在原输入框确认目标和工作区，保留草稿并仅由再次发送提交任务", async () => {
  render();
  expect(button("[data-deepseek-thinking]")).toBeTruthy();
  expect(button("[data-deepseek-search]")).toBeTruthy();
  type("/dsh 整理目录");
  press(input(), "Enter");
  await ready();
  expect(dialog()?.textContent).toContain("测试设备");
  expect(dialog()?.textContent).toContain("deepseek-v4-flash");
  expect(dialog()?.querySelectorAll("input")).toHaveLength(1);
  expect(dialog()?.querySelectorAll("[data-work-engine]")).toHaveLength(3);
  expect(button('[data-work-engine="dsh"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(button('[data-work-engine="codex"]')?.disabled).toBe(true);
  expect(sent()).toHaveLength(0);
  press(dialog()!, "Escape");
  expect(dialog()).toBeNull();
  expect(input().value).toBe("/dsh 整理目录");
  expect(writes).toHaveLength(0);
  click("[data-composer-send]");
  await ready();
  click("[data-work-save]");
  await vi.waitFor(() => expect(button('[data-work-selector="work"]')).toBeTruthy());
  expect(writes).toEqual([{ path: "/api/work/bots/engineer/threads/project", value: {
    mode: "work", engine: "dsh", workspace: "/project", confirmed: true,
  } }]);
  expect(input().value).toBe("/dsh 整理目录");
  expect(sent()).toHaveLength(0);
  press(input(), "Enter");
  expect(sent()).toHaveLength(1);
  expect(sent()[0]![0]).toMatchObject({ botId: bot.id, threadId: bot.threadId, text: "/dsh 整理目录" });
});

it("自定义渠道可用同一套模式和引擎，目标设备选取文件夹，失败后允许重试和切回聊天", async () => {
  bot.modelSelection = { instanceId: "private-vendor", model: "my-model" };
  instance = { ...instance, instanceId: "private-vendor", driverKind: "openai-compat" };
  vi.stubGlobal("ogb", { pickFolder: vi.fn(async () => "/chosen") });
  render();
  expect(button("[data-deepseek-thinking]")).toBeNull();
  click("[data-work-selector]");
  await ready();
  click('[data-work-mode="auto"]');
  await ready();
  click('[data-work-engine="claude"]');
  click('[aria-label="选择工作区文件夹"]');
  await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>("[data-work-workspace]")?.value).toBe("/chosen"));
  expect(dialog()?.textContent).toContain("my-model");
  patchError = "conflict";
  click("[data-work-save]");
  await vi.waitFor(() => expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("稍后再试"));
  patchError = "请确认设备并选择该设备上的可用工作目录。";
  click("[data-work-save]");
  await vi.waitFor(() => expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("工作目录"));
  expect(document.querySelector<HTMLInputElement>("[data-work-workspace]")?.value).toBe("/chosen");
  patchError = "";
  click("[data-work-save]");
  await vi.waitFor(() => expect(button('[data-work-selector="auto"]')).toBeTruthy());
  expect(thread).toMatchObject({ engine: "claude", workspace: "/chosen", confirmed: true });
  click("[data-work-selector]");
  await ready();
  click('[data-work-mode="chat"]');
  click("[data-work-save]");
  await vi.waitFor(() => expect(thread.mode).toBe("chat"));
  expect(thread.confirmed).toBe(false);
});

it("只向宿主发送一次安装与取消请求，迟到的安装回执不覆写取消结果", async () => {
  render();
  click("[data-work-selector]");
  await ready();
  click('[data-work-mode="work"]');
  await ready();
  click('[data-work-engine="codex"]');
  expect(button("[data-work-save]")?.disabled).toBe(true);
  click("[data-work-install]");
  await vi.waitFor(() => expect(button("[data-work-install]")?.textContent).toBe("取消安装"));
  click("[data-work-install]");
  await vi.waitFor(() => expect(button("[data-work-install]")?.textContent).toBe("安装"));
  expect(writes).toEqual([
    { path: "/api/work/engines/codex/install", value: {} },
    { path: "/api/work/engines/codex/cancel", value: {} },
  ]);
  finishInstall!(Response.json({ engines: engines.map((one) => ({ ...one, installed: true })) }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(button("[data-work-save]")?.disabled).toBe(true);
  expect(button("[data-work-install]")?.textContent).toBe("安装");
});

it("从新聊天创建真实线程时，草稿、附件和提及随原输入框迁移", async () => {
  bot.threadId = newChatThreadId(bot.id);
  render();
  const previous = draft();
  const file = { id: "note", kind: "file" as const, name: "plan.txt", path: "/project/plan.txt", size: 4 };
  const text = "/work 请 @同事 核对文件";
  flushSync(() => restoreComposerDraft(previous, { text, attachments: [file] }));
  mentionPicksFor(previous).pick({ id: "teammate", name: "同事", bot: true });
  click("[data-composer-send]");
  const create = fixture.dispatch.mock.calls.find(([action]) => action.type === "makeNewChat")![0];
  expect(create).toMatchObject({ botId: "engineer", threadId: "new-chat-engineer" });
  // 原 store 通过 taskSwitched 提供新对象，挂载新输入框后再通知 onMade。
  bot = { ...bot, threadId: "made" };
  render();
  flushSync(() => create.onMade(bot.threadId));
  await ready();
  expect(input().value).toBe(text);
  expect(getDraftAttachments(localStorage, draft())).toEqual([file]);
  expect(mentionPicksFor(draft()).ids(text)).toEqual(["teammate"]);
  expect(getDraft(localStorage, previous)).toBe("");
  expect(getDraftAttachments(localStorage, previous)).toEqual([]);
  expect(sent()).toHaveLength(0);
  click("[data-work-save]");
  await vi.waitFor(() => expect(writes[0]?.path).toBe("/api/work/bots/engineer/threads/made"));
});

it("命令只在开头匹配，键盘确认空命令后仍等用户输入任务", async () => {
  render();
  type("/ds");
  expect(document.querySelector('[role="option"]')?.textContent).toContain("/dsh");
  type("/dsh");
  press(input(), "Enter");
  await ready();
  click("[data-work-save]");
  await vi.waitFor(() => expect(input().value).toBe(""));
  expect(sent()).toHaveLength(0);
  type("讨论一下 /work");
  expect(document.querySelector('[role="option"]')).toBeNull();
});

it("非管理员不能用工作命令绕过授权，也不将工作内容交给普通聊天", () => {
  fixture.owner = false;
  render();
  expect(button("[data-work-selector]")).toBeNull();
  type("/work 检查文件");
  press(input(), "Enter");
  expect(sent()).toHaveLength(0);
  expect(input().value).toBe("/work 检查文件");
  expect(writes).toHaveLength(0);
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "error", message: "当前设备没有工作权限。" });
});


it("从已有对话用 /new 指向工作命令，确认的是新线程而非旧线程", async () => {
  bot.tasks = [{ threadId: bot.threadId, title: "已有任务", createdAt: 1 }];
  bot.messages = [{ id: "earlier", role: "user", kind: "text", text: "旧任务", at: 1 }];
  bot.activeLeafId = "earlier";
  thread = { ...thread, mode: "work", confirmed: true };
  render();
  type("/new /dsh 编写测试");
  press(input(), "Enter");
  const actions = fixture.dispatch.mock.calls.map(([action]) => action);
  expect(actions).toContainEqual({ type: "newTask", botId: bot.id });
  const create = actions.find((action) => action.type === "makeNewChat");
  expect(create.threadId).toBe(newChatThreadId(bot.id));
  expect(sent()).toHaveLength(0);
  // 回调早于 React 挂载的情况也必须只提交给新线程。
  bot = { ...bot, threadId: "second", tasks: [], messages: [] };
  thread = { ...thread, mode: "chat", confirmed: false };
  flushSync(() => create.onMade(bot.threadId));
  render();
  await ready();
  expect(input().value).toBe("/dsh 编写测试");
  click("[data-work-save]");
  await vi.waitFor(() => expect(writes[0]?.path).toBe("/api/work/bots/engineer/threads/second"));
});

it("配对设备变化后，旧窗口不得向另一台设备提交工作区或安装请求", async () => {
  render();
  type("/dsh 核对文件");
  press(input(), "Enter");
  await ready();
  const fetch = vi.fn(async () => Response.json({}));
  setRelayLink({ fetch, close: vi.fn() });
  click("[data-work-save]");
  expect(fetch).not.toHaveBeenCalled();
  expect(writes).toHaveLength(0);
  expect(input().value).toBe("/dsh 核对文件");
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("已切换目标设备");
});

it("自动模式的目录授权过期后，普通聊天仍可发送，工作请求重新确认", async () => {
  bot.name = "小助手";
  thread = { ...thread, mode: "auto", confirmed: false };
  render();
  await vi.waitFor(() => expect(button('[data-work-selector="auto"]')).toBeTruthy());
  type("早上好");
  press(input(), "Enter");
  expect(sent()).toHaveLength(1);
  expect(dialog()).toBeNull();
  type("请检查项目文件");
  press(input(), "Enter");
  await ready();
  expect(button('[data-work-mode="auto"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(sent()).toHaveLength(1);
  expect(input().value).toBe("请检查项目文件");
});

it("自动模式按角色识别工程师，会在授权失效后重新确认", async () => {
  bot.name = "小助手";
  bot.title = "工程师";
  thread = { ...thread, mode: "auto", confirmed: false };
  render();
  await vi.waitFor(() => expect(button('[data-work-selector="auto"]')).toBeTruthy());
  type("继续");
  press(input(), "Enter");
  await ready();
  expect(sent()).toHaveLength(0);
  expect(input().value).toBe("继续");
});

const delegationField = (field: "count" | "concurrency") => document.querySelector<HTMLInputElement>(`[data-work-${field}]`)!;
function change(field: "count" | "concurrency", value: string) {
  const target = delegationField(field);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(target, value);
  flushSync(() => target.dispatchEvent(new Event("input", { bubbles: true })));
}

it("在 DSH 工作区显式授权下一条任务，检查整数上下界和并发默认值", async () => {
  render();
  click("[data-work-selector]");
  await ready();
  expect(button("[data-work-delegation]")).toBeNull();
  click('[data-work-mode="auto"]');
  await ready();
  expect(button("[data-work-delegation]")).toBeNull();
  click('[data-work-mode="work"]');
  await ready();
  expect(button("[data-work-delegation]")?.getAttribute("aria-checked")).toBe("false");
  click("[data-work-delegation]");
  expect(delegationField("count").value).toBe("4");
  expect(delegationField("concurrency").value).toBe("4");
  expect(dialog()?.textContent).toContain("费用");
  for (const invalid of ["3", "4.5", "129", "9007199254740992", ""]) {
    change("count", invalid);
    expect(button("[data-work-save]")?.disabled).toBe(true);
    expect(delegationField("count").getAttribute("aria-invalid")).toBe("true");
  }
  change("count", "5");
  expect(delegationField("concurrency").value).toBe("5");
  change("count", "128");
  expect(delegationField("concurrency").value).toBe("8");
  for (const invalid of ["0", "129", "1.25", ""]) {
    change("concurrency", invalid);
    expect(button("[data-work-save]")?.disabled).toBe(true);
    expect(delegationField("concurrency").getAttribute("aria-invalid")).toBe("true");
  }
  change("concurrency", "128");
  expect(button("[data-work-save]")?.disabled).toBe(false);
  change("concurrency", "1");
  click("[data-work-save]");
  await vi.waitFor(() => expect(button('[data-work-delegation-badge="pending"]')?.textContent).toContain("128"));
  expect(writes).toEqual([{ path: "/api/work/bots/engineer/threads/project", value: {
    mode: "work", engine: "dsh", workspace: "/project", confirmed: true, delegation: { count: 128, concurrency: 1 },
  } }]);
  expect(sent()).toHaveLength(0);
});

it("重新查看不会重新授权，关闭开关撤回尚未执行的分工", async () => {
  thread = { ...thread, mode: "work", confirmed: true, delegation: { count: 4, concurrency: 2 } };
  render();
  await vi.waitFor(() => expect(button('[data-work-delegation-badge="pending"]')).toBeTruthy());
  click("[data-work-selector]");
  await ready();
  expect(button("[data-work-delegation]")?.getAttribute("aria-checked")).toBe("true");
  expect(delegationField("concurrency").value).toBe("2");
  click("[data-work-save]");
  expect(writes).toHaveLength(0);
  click("[data-work-selector]");
  await ready();
  click("[data-work-delegation]");
  click("[data-work-save]");
  await vi.waitFor(() => expect(button("[data-work-delegation-badge]")).toBeNull());
  expect(writes[0]?.value).toEqual({ mode: "work", engine: "dsh", workspace: "/project", confirmed: true });
});

it("切换引擎或离开工作模式不转交分工授权", async () => {
  thread = { ...thread, mode: "work", confirmed: true, delegation: { count: 12, concurrency: 8 } };
  render();
  click("[data-work-selector]");
  await ready();
  click('[data-work-engine="claude"]');
  expect(button("[data-work-delegation]")).toBeNull();
  click('[data-work-engine="dsh"]');
  expect(button("[data-work-delegation]")?.getAttribute("aria-checked")).toBe("false");
  click("[data-work-delegation]");
  click('[data-work-mode="auto"]');
  expect(button("[data-work-delegation]")).toBeNull();
  click("[data-work-save]");
  await vi.waitFor(() => expect(thread.mode).toBe("auto"));
  expect(writes[0]?.value).not.toHaveProperty("delegation");
});

it("同会话显示临时子任务状态，隐藏后不打断执行或重复分派", async () => {
  thread = {
    ...thread, mode: "work", confirmed: true,
    current: { engine: "dsh", phase: "running", sessionId: "main", model: "deepseek-v4-flash", delegation: {
      phase: "running", concurrency: 2, tasks: [
        { index: 0, phase: "waiting" }, { index: 1, phase: "starting" },
        { index: 2, phase: "running", childId: "internal-session", runId: "private-run" }, { index: 3, phase: "completed" },
      ],
    } },
  };
  bot.busy = true;
  render();
  await vi.waitFor(() => expect(button('[data-work-delegation-badge="running"]')?.textContent).toBe("1/4"));
  click("[data-work-selector]");
  await vi.waitFor(() => expect(dialog()?.querySelector("[data-work-delegation-progress]")).toBeTruthy());
  expect(dialog()?.textContent).toContain("排队中 1 · 启动中 1 · 执行中 1 · 已完成 1");
  expect(dialog()?.querySelectorAll("li")).toHaveLength(4);
  expect(dialog()?.textContent).not.toContain("internal-session");
  expect(dialog()?.textContent).not.toContain("private-run");
  expect(button("[data-work-save]")).toBeNull();
  press(dialog()!, "Escape");
  expect(fixture.dispatch).not.toHaveBeenCalled();
  expect(writes).toHaveLength(0);
  click('[data-composer-end="stop"]');
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "interrupt", botId: bot.id, threadId: bot.threadId });
});

it("完成、失败、取消和中断分开展示，结束后不再预选下一条分工", async () => {
  thread = {
    ...thread, mode: "work", confirmed: true,
    current: { engine: "dsh", phase: "failed", sessionId: "main", model: "deepseek-v4-flash", delegation: {
      phase: "interrupted", concurrency: 3, tasks: [
        { index: 0, phase: "cancelled" }, { index: 1, phase: "failed" },
        { index: 2, phase: "interrupted" }, { index: 3, phase: "completed" },
      ],
    } },
  };
  render();
  click("[data-work-selector]");
  await ready();
  expect(dialog()?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("4");
  expect(dialog()?.textContent).toContain("已完成 1 · 已取消 1 · 失败 1 · 已中断 1");
  expect(button("[data-work-delegation]")?.getAttribute("aria-checked")).toBe("false");
  expect(writes).toHaveLength(0);
});

it("请求发出前再次拒绝未确认、非 DSH、非法数量和并发", async () => {
  const work = { mode: "work" as const, engine: "dsh" as const, confirmed: true, workspace: "/project", delegation: { count: 4, concurrency: 2 } };
  for (const invalid of [
    { ...work, mode: "auto" as const }, { ...work, engine: "codex" as const }, { ...work, confirmed: false },
    { ...work, delegation: { count: 129, concurrency: 8 } }, { ...work, delegation: { count: 4, concurrency: 5 } },
    { ...work, delegation: { count: 4.5, concurrency: 1 } }, { ...work, delegation: { count: 4, concurrency: NaN } },
  ]) await expect(saveWorkThread(bot.id, bot.threadId, invalid)).rejects.toThrow(/分工/);
  expect(writes).toHaveLength(0);
});

it("回到会话后读取分工的消费进度，切换线程立即清除旧徽标", async () => {
  thread = { ...thread, mode: "work", confirmed: true, delegation: { count: 128, concurrency: 8 } };
  render();
  await vi.waitFor(() => expect(button('[data-work-delegation-badge="pending"]')).toBeTruthy());
  thread = {
    ...thread, delegation: undefined,
    current: { engine: "dsh", phase: "running", sessionId: "one", model: "deepseek-v4-flash", delegation: {
      phase: "running", concurrency: 8, tasks: Array.from({ length: 128 }, (_, index) => ({
        index, phase: index < 20 ? "completed" : index < 28 ? "running" : "waiting",
      })),
    } },
  };
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(button('[data-work-delegation-badge="running"]')?.textContent).toBe("20/128"));
  bot = { ...bot, threadId: "another" };
  thread = { ...thread, current: undefined, mode: "chat", confirmed: false };
  render();
  expect(button("[data-work-delegation-badge]")).toBeNull();
  expect(writes).toHaveLength(0);
  expect(sent()).toHaveLength(0);
});

it("重复编号和超过上限的分工进度不交付界面", async () => {
  for (const count of [4, 129]) {
    thread.current = { engine: "dsh", phase: "running", sessionId: "one", model: "deepseek-v4-flash", delegation: {
      phase: "running", concurrency: 4,
      tasks: Array.from({ length: count }, (_, index) => ({ index: count === 4 ? 0 : index, phase: "running" })),
    } };
    await expect(getWorkThread(bot.id, bot.threadId)).rejects.toThrow(/工作区设置/);
  }
});
