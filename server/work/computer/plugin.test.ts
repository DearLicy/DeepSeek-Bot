import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { expect, it, vi } from "vitest";
import { installPermissionBridge, type Command, type NativeStatus, type PermissionContext, type Platform } from "./plugin.ts";

const id = "e".repeat(64);
const sessionId = "first";
const topic = "deepseek-bot/computer";

function fixture(platform: Platform = "macos") {
  let changed!: (ns: string, revision: number) => void;
  let activity!: (entry: { sessionId: string; target: { appName: string }; input: string }) => void;
  let dispatch!: Parameters<PermissionContext["on"]>[1];
  const bus = new EventEmitter();
  const channel = Object.assign(bus, {
    connected: true,
    send: vi.fn((message: { request: string; state?: NativeStatus }) => { bus.emit(message.request, message.state); }),
  });
  const state = {
    enabled: false, revision: 0, macAllowed: true, capture: true, locked: false as boolean | null, stored: true,
  };
  const revoke = vi.fn(async (target: string) => { if (target === id) state.stored = false; });
  const access = {
    systemStatus: vi.fn(async () => platform === "macos"
      ? { platform: "darwin", accessibility: state.macAllowed, screenRecording: state.capture, helper: { path: "private" } }
      : { platform: "windows", sessionLocked: state.locked, captureAvailable: state.capture, elevated: true }),
    requestPermission: vi.fn(async () => { state.macAllowed = true; }),
    openSettings: vi.fn(async () => {}), revoke,
    applications: vi.fn(async () => ({
      allowedApps: state.stored ? [{ id, name: "文稿", iconPath: "private", executablePath: "private" }] : [],
    })),
  };
  const settings = {
    describe: () => [{ ns: "ui-cua", value: { enabled: state.enabled }, revision: state.revision }],
    update: vi.fn(async (ns: string, patch: { enabled: boolean }, revision: number) => {
      if (ns !== "ui-cua" || revision !== state.revision) throw new Error();
      state.enabled = patch.enabled;
      state.revision++;
    }),
  };
  let guidance!: (ctx: { session?: { id: string } }) => string;
  const prompt = {
    getSectionOrder: (name: string) => name === "TOOL_COMPUTER_USE" ? 3000 : NaN,
    section({ order, text }: { order: number; text: typeof guidance }) {
      if (!Number.isFinite(order)) throw new TypeError("order must be a finite number");
      guidance = text;
      return () => {};
    },
  };
  const context = {
    get(name: string) {
      if (name === "systemPrompt") return prompt;
      if (name === "settings") return settings;
      return name === "cuaAccess" && state.enabled ? new Proxy(access, {}) : undefined;
    },
    on(event: string, callback: typeof dispatch | typeof activity | typeof changed) {
      if (event === "tools/execute") dispatch = callback as typeof dispatch;
      else if (event === "settings/document-updated") changed = callback as typeof changed;
      else activity = callback as typeof activity;
      return () => {};
    },
    effect(start: () => () => void) { return start(); },
  };
  installPermissionBridge(context as unknown as PermissionContext, platform, channel as unknown as NodeJS.Process);
  const command = async (input: Command): Promise<NativeStatus | undefined> => {
    const request = randomUUID();
    const response = once(bus, request);
    bus.emit("message", { topic, input, request });
    return (await response)[0];
  };
  const send = (action: "enable" | "disable" | "status") => command({ sessionId, action });
  const operation = (method: string, params: object = {}, next = async () => ({ isError: false }), session = sessionId) =>
    dispatch({ name: "cua", arguments: { method, params: { appHandle: "app", windowId: "window", ...params } },
      signal: new AbortController().signal, agent: { id: session } }, next);
  return { state, command, send, dispatch, activity, operation, access, settings, bus, channel, guidance, changed };
}

it("遵循原生提示词顺序，只给当前授权会话提供桌面操作要求", async () => {
  const { send, guidance } = fixture();
  const context = { session: { id: sessionId } };
  expect(guidance(context)).toBe("");
  await send("enable");
  expect(guidance(context)).toContain("内置浏览器");
  expect(guidance({ session: { id: "other" } })).toBe("");
  await send("disable");
  expect(guidance(context)).toBe("");
});

it("确认系统能力期间切换设置则不再派发操作", async () => {
  const { send, operation, access, state } = fixture("windows");
  await send("enable");
  access.systemStatus.mockImplementationOnce(async () => {
    state.revision++;
    return { platform: "windows", sessionLocked: false, captureAvailable: true, elevated: true };
  });
  const next = vi.fn(async () => ({ isError: false }));
  await expect(operation("screenshot", {}, next)).rejects.toThrow("确认");
  expect(next).not.toHaveBeenCalled();
});

it("脚本与原始操作必须属于已授权会话，其他工具不受影响", async () => {
  const { operation, send, dispatch } = fixture();
  const next = vi.fn(async () => ({ isError: false }));
  const input = { name: "cua_run_code", agent: { id: sessionId }, signal: new AbortController().signal };
  await expect(dispatch(input, next)).rejects.toThrow("确认");
  await expect(operation("getState", {}, next)).rejects.toThrow("确认");
  expect(next).not.toHaveBeenCalled();
  await send("enable");
  await expect(operation("screenshot", {}, next, "other")).rejects.toThrow("确认");
  await dispatch({ ...input, name: "read" }, next);
  await dispatch(input, next);
  expect(next).toHaveBeenCalledTimes(2);
});
it("只保留真实权限与应用摘要，拒绝系统级输入，停用后旧授权不可继续", async () => {
  const { send, operation, channel, settings, state, activity } = fixture();
  expect(await send("status")).toMatchObject({ enabled: false });
  expect(settings.update).not.toHaveBeenCalled();
  expect(await send("enable")).toMatchObject({ ready: true, applications: [{ id, name: "文稿" }] });
  await operation("getState");
  await expect(operation("pressKey", { useSystemInput: true })).rejects.toThrow("范围");
  await operation("typeText", { text: "private" });
  activity({ sessionId: "other", target: { appName: "private" }, input: "private" });
  activity({ sessionId, target: { appName: "文稿" }, input: "private" });
  expect(await send("status")).toMatchObject({ phase: "verify", recent: ["文稿"] });
  await send("disable");
  expect(state.stored).toBe(true);
  await expect(operation("getState")).rejects.toThrow("确认");
  expect(JSON.stringify(channel.send.mock.calls)).not.toContain("private");
});
it("观察后只允许操作同一窗口，操作后需重新观察同一窗口复核", async () => {
  const { send, operation } = fixture();
  await send("enable");
  await expect(operation("click")).rejects.toThrow("观察");
  await operation("screenshot");
  await expect(operation("click", { appHandle: "other" })).rejects.toThrow("观察");
  await operation("click");
  await expect(operation("getState", { windowId: "other" })).rejects.toThrow("核对");
  await expect(operation("pressKey")).rejects.toThrow("观察");
  await operation("getState");
  await operation("pressKey");
  await operation("getState", {}, async () => ({ isError: true }));
  await expect(operation("click")).rejects.toThrow("观察");
});
it("操作串行，撤销同时停止已运行及等待中的操作并卸载驱动", async () => {
  const { command, send, dispatch, operation, state, access } = fixture();
  await send("enable");
  await operation("getState");
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  const input = {
    name: "cua", agent: { id: sessionId }, arguments: { method: "click", params: { appHandle: "app", windowId: "window" } },
    signal: new AbortController().signal,
  };
  const before = input.signal;
  const result = dispatch(input, async () => {
    started();
    await once(input.signal, "abort");
    return { isError: false };
  });
  await running;
  const next = vi.fn(async () => ({ isError: false }));
  const behind = operation("getState", {}, next);
  const settled = Promise.allSettled([result, behind]);
  expect(next).not.toHaveBeenCalled();
  expect(await command({ action: "revoke", sessionId, id })).toMatchObject({ enabled: false });
  expect((await settled).map(entry => entry.status)).toEqual(["rejected", "rejected"]);
  expect(input.signal).toBe(before);
  expect(next).not.toHaveBeenCalled();
  expect(access.revoke).toHaveBeenCalledWith(id);
  expect(state).toMatchObject({ enabled: false, stored: false });
});
it("系统授权每次重新确认，未获 macOS 权限时暂停", async () => {
  const { operation, send, state, command, access } = fixture();
  state.macAllowed = false;
  expect(await send("enable")).toMatchObject({ ready: false, accessibility: false });
  await expect(operation("getApp")).rejects.toThrow("确认");
  await command({ action: "open", permission: "accessibility", sessionId });
  expect(access.openSettings).toHaveBeenCalledWith("accessibility", "zh");
  expect(await command({ action: "request", permission: "accessibility", sessionId })).toMatchObject({ ready: true });
  await operation("getState");
  state.capture = false;
  await expect(operation("click")).rejects.toThrow("确认");
});
it("Windows 锁屏、未知会话和不可截屏均拒绝执行", async () => {
  const { operation, send, state } = fixture("windows");
  expect(await send("enable")).toMatchObject({ ready: true });
  await operation("getState");
  for (const locked of [null, true, false]) {
    state.locked = locked;
    state.capture = locked !== false;
    await expect(operation("click")).rejects.toThrow("确认");
  }
});
it("进程失联后保留拒绝检查，Linux 上无法请求 DSH 系统权限", async () => {
  const { send, operation, bus } = fixture();
  await send("enable");
  bus.emit("disconnect");
  await expect(operation("getState")).rejects.toThrow("确认");
  const other = fixture("other");
  expect(await other.send("enable")).toBeUndefined();
  expect(other.settings.update).not.toHaveBeenCalled();
});

it("原生 DSH 设置停用后立即取消在途操作，再开启时仍需要重新确认", async () => {
  const { send, state, changed, dispatch, operation } = fixture();
  await send("enable");
  const input = {
    name: "cua", agent: { id: sessionId }, signal: new AbortController().signal,
    arguments: { method: "getState", params: { appHandle: "fixture" } },
  };
  await expect(dispatch(input, async () => {
    changed("unrelated", 1);
    expect(input.signal.aborted).toBe(false);
    state.enabled = false;
    changed("ui-cua", ++state.revision);
    expect(input.signal.aborted).toBe(true);
    state.enabled = true;
    changed("ui-cua", ++state.revision);
    return { isError: false };
  })).rejects.toMatchObject({ name: "AbortError" });
  expect(await send("status")).toMatchObject({ enabled: false });
  await expect(operation("getState")).rejects.toThrow("确认");
});
