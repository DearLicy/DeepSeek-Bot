import { expect, it } from "vitest";
import { MASCOT_GRADIENT_IDS } from "../../shared/bot-avatar";
import { MASCOT_BODY_IDS } from "../../shared/mascot-bodies";
import type { Bot, InstanceInfo } from "@/state/store";
import { botRole } from "./bot-roles";
import { DEEPSEEK_ROLES, existingDeepSeekRole, roleModel } from "./deepseek-roles";
import { matchesReadyBot, readyBot, readyBotCopy, readyBotTemplate } from "./ready-bots";

const selection = { instanceId: "custom-id", model: "fixture-model", effort: "high" as const };
const defaults = () => ({
  profile: { modelSelection: selection, approvalMode: "ask" as const, computer: "local" as const, cwd: "/project" },
  skills: [], memory: {}, routines: [],
});

it("团队库与创建表单使用同一组五个中文角色", () => {
  expect(DEEPSEEK_ROLES.map(role => role.name)).toEqual(["DeepSeek", "工程师", "研究员", "办公助手", "自动化助手"]);
  for (const role of DEEPSEEK_ROLES) {
    expect(readyBot(role.id)).toBe(role);
    expect(botRole(role.id)).toMatchObject({ name: role.name, title: role.title, soul: role.soul });
    expect(readyBotCopy(role)).toEqual({ title: role.title, description: role.description, tryAsking: role.tryAsking[0] });
    expect(matchesReadyBot(role, role.name)).toBe(true);
    expect(MASCOT_BODY_IDS).toContain(role.look.mascotBody);
    expect(MASCOT_GRADIENT_IDS).toContain(role.look.mascotBodyColor);
    expect(role.soul).toContain("未授权附件");
  }
});

it("不会扩大新角色权限或带入其他助手的记忆、模型密钥和活动定时任务", () => {
  for (const role of DEEPSEEK_ROLES) {
    const initial = defaults();
    const created = readyBotTemplate(initial, role);
    expect(created.profile).toMatchObject({ ...initial.profile, ...role.look, name: role.name });
    expect(created.profile.modelSelection).not.toBe(initial.profile.modelSelection);
    expect(created.memory).toEqual({});
    expect(created.routines.every(routine => routine.enabled === false)).toBe(true);
    expect(initial).toEqual(defaults());
  }
  const automation = readyBotTemplate(defaults(), readyBot("automation")!);
  expect(automation.routines).toEqual([expect.objectContaining({ name: "工作日待办提醒", enabled: false, overlap: "skip" })]);
});

it("同名角色只复用可见名册中的现有助手", () => {
  const active = { id: "active", name: " DeepSeek " } as Bot;
  const hidden = { ...active, hidden: true };
  const moved = { ...active, movedTo: {} } as Bot;
  expect(existingDeepSeekRole("assistant", [hidden, moved, active])).toBe(active);
  expect(existingDeepSeekRole("assistant", [hidden, moved])).toBeUndefined();
  expect(existingDeepSeekRole("inbox", [active])).toBeUndefined();
});

it("通用助手改名后仍沿用当前成员的已有身份，不会打开他人的同名会话", () => {
  const other = { name: "DeepSeek", defaultBot: { person: "other@example.test" } } as Bot;
  const own = { name: "小助手", defaultBot: { person: "owner@example.test" } } as Bot;
  expect(existingDeepSeekRole("assistant", [other, own], "OWNER@example.test")).toBe(own);
  expect(existingDeepSeekRole("assistant", [other], "owner@example.test")).toBeUndefined();
  expect(existingDeepSeekRole("assistant", [other])).toBeUndefined();
});

it("只继承可用的官方或自定义会话模型，排除密钥、历史和不可用的 CLI", () => {
  const instance = { instanceId: selection.instanceId, driverKind: "openai-compat", snapshot: { state: "available" } } as InstanceInfo;
  const selected = {
    threadId: "here", modelSelection: { instanceId: "deepseekOfficial", model: "deepseek-flash" },
    tasks: [{ threadId: "here", modelSelection: { ...selection, key: "fixture-only", other: "private" } }],
  } as unknown as Bot;
  expect(roleModel(selected, [instance])).toEqual(selection);
  expect(roleModel(selected, [{ ...instance, access: "custom", snapshot: { state: "available", authenticated: false } }])).toEqual(selection);
  expect(roleModel(selected, [{ ...instance, driverKind: "claudeAgent" }])).toBeUndefined();
  expect(roleModel(selected, [{ ...instance, snapshot: { state: "unavailable" } }])).toBeUndefined();
  const official = { ...instance, instanceId: "deepseekOfficial", driverKind: "deepseekOfficial" };
  expect(roleModel({ ...selected, tasks: [] }, [official])).toEqual(selected.modelSelection);
});
