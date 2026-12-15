// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getDraft, getDraftAttachments, getDraftChannelMode, restoreComposerDraft } from "@/lib/drafts";
import { setRelayLink } from "@/lib/relay-server";
import type { Bot } from "@/state/store";
import type { PluginHost, PluginResult } from "../../../shared/plugins/types";
import type { EventSeed } from "../RoutineCalendarPage";
import { PluginActions } from "./PluginActions";

const control = vi.hoisted(() => ({
  api: vi.fn(), dispatch: vi.fn(), dismiss: vi.fn(), leave: vi.fn(), command: vi.fn(),
  skin: vi.fn(), wear: vi.fn(), routine: vi.fn(), catalog: vi.fn(), create: vi.fn(), state: vi.fn(),
}));
vi.mock("@/state/store-ref", () => ({ useStoreRef: () => ({ state: control.state, dispatch: control.dispatch }) }));
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => control.dispatch }));
vi.mock("@/state/api", () => ({ api: control.api }));
vi.mock("@/state/store", () => ({ api: control.api }));
vi.mock("@/lib/skins", () => ({ THEME_SKINS: { light: "daylight", dark: "midnight" }, applySkinChoice: control.skin }));
vi.mock("@/lib/theme/runtime", () => ({ wearTheme: control.wear }));
vi.mock("@/lib/app-triggers", () => ({ appTriggerApi: { events: control.catalog, create: control.create } }));
vi.mock("@/lib/i18n", () => ({ t: (key: string) => key }));
vi.mock("../Avatar", () => ({ BotAvatar: () => null }));
vi.mock("../Select", () => ({ Select: "select" }));
vi.mock("../WebhookTrigger", () => ({ suggestedName: () => "新任务" }));
vi.mock("../TemplateCard", () => ({ TemplateDetailsBody: ({ details }: { details: unknown }) => JSON.stringify(details) }));
vi.mock("../RoutineCalendarPage", () => ({
  EventEditor: (props: { seed: EventSeed }) => { control.routine(props); return null; },
}));

let root: Root;
let container: HTMLDivElement;
const bot = {
  id: "bot1", name: "助手", color: "blue", threadId: "chat1", busy: false, unread: false,
  title: "", description: "", notifications: false, messages: [], modelSelection: { instanceId: "deepseekOfficial", model: "deepseek-v4-flash" },
} satisfies Bot;
const draft = `bot:${bot.id}:${bot.threadId}`;
const attachment = { kind: "file" as const, id: "old", name: "旧附件", path: "/old", size: 10 };
const base = { text: "核对数据", label: "报表" };
const team: PluginResult = { ...base, kind: "team", team: [{ name: "复核员", instructions: "核对来源" }] };
const theme: PluginResult = { ...base, kind: "theme", theme: { mode: "dark", accent: "#4466aa" } };
const scheduled: PluginResult = {
  ...base, kind: "routine", target: "work", trigger: { type: "daily", label: "报表", time: "08:35", command: 0 },
};
const changeDevice = () => setRelayLink({ fetch: vi.fn(), close: vi.fn() });
function render(result: PluginResult, host: PluginHost = "server") {
  flushSync(() => root.render(createElement(PluginActions, {
    result, bot, host, onDismiss: control.dismiss, onLeave: control.leave, onCommand: control.command,
  })));
}
const action = () => container.querySelector<HTMLButtonElement>("[data-plugin-action]");
function click(button = action()) {
  expect(button?.disabled).toBe(false);
  flushSync(() => button!.click());
}

beforeEach(() => {
  vi.resetAllMocks();
  control.state.mockReturnValue({ bots: [bot] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  restoreComposerDraft(draft, { text: "原文", attachments: [attachment], channelMode: "goal" });
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  restoreComposerDraft(draft, { text: "", attachments: [] });
  setRelayLink(null);
  vi.unstubAllEnvs();
});

it.each(["draft", "work", "card"] as const)("主动放入 %s 草稿，保留原文、附件及原通道，禁止自动发送", kind => {
  render({ ...base, kind });
  expect(getDraft(localStorage, draft)).toBe("原文");
  expect(control.dispatch).not.toHaveBeenCalled();
  click();
  expect(getDraft(localStorage, draft)).toBe(kind === "work" ? "/work 核对数据\n\n原文" : "原文\n\n核对数据");
  expect(getDraftAttachments(localStorage, draft)).toEqual([attachment]);
  expect(getDraftChannelMode(localStorage, draft)).toBe("goal");
  expect(control.dispatch.mock.calls).toEqual([[{ type: "select", id: bot.id }]]);
  expect(control.leave).toHaveBeenCalledOnce();
  expect(control.api).not.toHaveBeenCalled();
});

it("卡片的首条关联指令需单独预览", () => {
  render({ ...base, kind: "card", command: 0 });
  click(Array.from(container.querySelectorAll("button")).find(button => button.textContent === "预览关联指令"));
  expect(control.command).toHaveBeenCalledWith(0);
  expect(control.dispatch).not.toHaveBeenCalled();
  expect(getDraft(localStorage, draft)).toBe("原文");
});

it.each(["设备", "会话", "新聊天"])("切换%s后放弃旧回执", mode => {
  render({ ...base, kind: "draft" });
  if (mode === "设备") changeDevice();
  else if (mode === "新聊天") control.state.mockReturnValue({ bots: [bot], newChat: { botId: bot.id } });
  else control.state.mockReturnValue({ bots: [{ ...bot, threadId: "chat2" }] });
  click();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("已切换");
  expect(control.dispatch).not.toHaveBeenCalled();
  expect(getDraft(localStorage, draft)).toBe("原文");
});

it("团队展示成员指令，点击后才走原版新增导入并选中新成员", async () => {
  const added = { ...bot, id: "new", name: "复核员" };
  control.api.mockResolvedValueOnce({ bots: [added] });
  render(team);
  expect(container.textContent).toContain("核对来源");
  expect(control.api).not.toHaveBeenCalled();
  click();
  await vi.waitFor(() => expect(control.leave).toHaveBeenCalledOnce());
  const [url, request] = control.api.mock.calls[0];
  expect(url).toBe("/api/teams/import?mode=add");
  expect(request.method).toBe("POST");
  expect(JSON.parse(request.body)).toMatchObject({
    format: "openmaus.team", version: 2, team: { members: [{ name: "复核员", soul: "核对来源" }] },
  });
  expect(control.dispatch.mock.calls).toEqual([[{ type: "botAdded", bot: added }], [{ type: "select", id: added.id }]]);
});

it("设备切换后忽略迟到的团队导入响应", async () => {
  control.api.mockResolvedValueOnce({ bots: [{ ...bot, id: "old-device" }] });
  render(team);
  click();
  changeDevice();
  await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("已切换"));
  expect(control.dispatch).not.toHaveBeenCalled();
  expect(control.leave).not.toHaveBeenCalled();
});

it("点击后导入并应用原生主题，不转交声明之外的样式", async () => {
  control.api.mockResolvedValueOnce({ id: "report" }).mockResolvedValueOnce({ ok: true });
  const tinted = { mode: "dark" as const, accent: "#4466aa", css: "body{display:none}" };
  render({ ...theme, theme: tinted });
  expect(control.api).not.toHaveBeenCalled();
  click();
  await vi.waitFor(() => expect(control.dismiss).toHaveBeenCalledOnce());
  expect(control.api.mock.calls.map(([path]) => path)).toEqual(["/api/themes/import", "/api/themes/active"]);
  const appearance = { name: "报表", skin: "midnight", accent: "#4466aa" };
  expect(JSON.parse(control.api.mock.calls[0][1].body)).toEqual({ mausbotTheme: 1, theme: appearance });
  expect(JSON.parse(control.api.mock.calls[1][1].body)).toEqual({ id: "report", skin: "midnight" });
  expect(control.wear).toHaveBeenCalledWith({ id: "report", theme: appearance });
});

it("主题保存后应用失败，可以重试且不会重复创建", async () => {
  control.api.mockResolvedValueOnce({ id: "report" }).mockRejectedValueOnce(new Error("失败")).mockResolvedValueOnce({ ok: true });
  render(theme);
  click();
  await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("主题已保存"));
  expect(control.wear).not.toHaveBeenCalled();
  click();
  await vi.waitFor(() => expect(control.dismiss).toHaveBeenCalledOnce());
  expect(control.api.mock.calls.map(([url]) => url)).toEqual(["/api/themes/import", "/api/themes/active", "/api/themes/active"]);
});

it("浏览器可在本地应用主题，工作、团队和日程需配对", () => {
  for (const result of [team, scheduled, { ...base, kind: "work" as const }]) {
    render(result, "browser");
    expect(action()).toBeNull();
    expect(container.textContent).toContain("配对");
  }
  render(theme, "browser");
  click();
  expect(control.wear).toHaveBeenCalledOnce();
  expect(control.api).not.toHaveBeenCalled();
});

it("纯网页配对入口不执行原生工作，切换设备后丢弃旧入口", () => {
  vi.stubEnv("VITE_DEEPSEEK_PAGES", "1");
  const show = vi.fn();
  window.addEventListener("deepseek-pair-required", show);
  try {
    render({ ...base, kind: "work" }, "browser");
    const link = container.querySelector<HTMLButtonElement>("[data-extension-pair]");
    click(link);
    expect(show).toHaveBeenCalledOnce();
    expect(control.leave).toHaveBeenCalledOnce();
    changeDevice();
    click(link);
    expect(show).toHaveBeenCalledOnce();
    expect(control.api).not.toHaveBeenCalled();
    expect(control.dispatch).not.toHaveBeenCalled();
    expect(getDraft(localStorage, draft)).toBe("原文");
  } finally {
    window.removeEventListener("deepseek-pair-required", show);
  }
});

it("定时工作交给原生日程编辑器，保留时分和线程，等待用户确认", async () => {
  render(scheduled);
  expect(control.routine).not.toHaveBeenCalled();
  click();
  await vi.waitFor(() => expect(control.routine).toHaveBeenCalled());
  const { seed, lockedBotId, routinesOnly } = control.routine.mock.calls[0][0];
  expect(lockedBotId).toBe(bot.id);
  expect(routinesOnly).toBe(true);
  expect(seed).toMatchObject({ daily: true, description: "/work 核对数据", resultsThreadId: bot.threadId });
  expect([new Date(seed.at).getHours(), new Date(seed.at).getMinutes()]).toEqual([8, 35]);
  expect(seed.canSave()).toBe(true);
  changeDevice();
  expect(seed.canSave()).toBe(false);
  expect(control.api).not.toHaveBeenCalled();
  expect(control.dispatch).not.toHaveBeenCalled();
});

it("应用事件不存在时不自动改为首项，手动选定后仍要确认，换设备不能保存", async () => {
  control.catalog.mockResolvedValue({ apps: [{
    app: "calendar", name: "日历", accounts: [], events: [{ event: "added", name: "新日程" }],
  }] });
  render({ ...base, kind: "routine", trigger: { type: "event", label: "报表", command: 0, event: "weekly-request" } });
  click();
  const dialog = () => document.querySelector('[role="dialog"]');
  await vi.waitFor(() => expect(dialog()?.querySelector("textarea")?.value).toBe(base.text), { timeout: 3_000 });
  const save = () => Array.from(dialog()!.querySelectorAll("button")).at(-1)!;
  expect(save().disabled).toBe(true);
  expect(dialog()?.textContent).toContain("weekly-request");
  const select = dialog()!.querySelectorAll("select")[1]!;
  select.value = "added";
  flushSync(() => select.dispatchEvent(new Event("change", { bubbles: true })));
  expect(save().disabled).toBe(false);
  changeDevice();
  click(save());
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("已切换");
  expect(control.create).not.toHaveBeenCalled();
});

it("应用事件匹配时选中正确的应用和事件，仅在点击原生保存按钮后创建", async () => {
  control.catalog.mockResolvedValue({ apps: [
    { app: "calendar", name: "日历", accounts: [], events: [{ event: "added", name: "新日程" }] },
    { app: "mail", name: "邮件", accounts: [], events: [{ event: "read", name: "已读" }, { event: "received", name: "收到" }] },
  ] });
  control.create.mockResolvedValue({ id: "saved" });
  render({ ...base, kind: "routine", trigger: { type: "event", label: "报表", command: 0, event: "received" } });
  click();
  const dialog = () => document.querySelector('[role="dialog"]');
  await vi.waitFor(() => expect(dialog()?.querySelector("textarea")?.value).toBe(base.text), { timeout: 3_000 });
  expect(Array.from(dialog()!.querySelectorAll("select"), select => select.value)).toEqual(["mail", "received"]);
  expect(control.create).not.toHaveBeenCalled();
  click(Array.from(dialog()!.querySelectorAll("button")).at(-1));
  expect(control.create).toHaveBeenCalledWith({ app: "mail", event: "received", botId: bot.id, name: base.label, prompt: base.text });
  await vi.waitFor(() => expect(control.dismiss).toHaveBeenCalledOnce());
});
