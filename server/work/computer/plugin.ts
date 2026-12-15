// 该函数在宿主与 DSH 之间只传权限摘要。输入、屏幕、图标、路径和应用句柄始终留在 DSH。
export type Platform = "macos" | "windows" | "other";
export type Permission = "accessibility" | "screenRecording";
export type Command =
  | { action: "status" | "enable" | "disable"; sessionId: string }
  | { action: "request" | "open"; sessionId: string; permission: Permission }
  | { action: "revoke"; sessionId: string; id: string };
export type Application = { id: string; name: string };
export type NativeStatus = {
  enabled: boolean;
  ready: boolean;
  phase: "idle" | "observe" | "operate" | "verify";
  applications: Application[];
  recent?: string[];
  accessibility?: boolean;
  screenRecording?: boolean;
  sessionLocked?: boolean | null;
  captureAvailable?: boolean;
  unavailable?: boolean;
};
type Execution = {
  agent?: { id: string };
  name: string;
  arguments?: unknown;
  signal: AbortSignal;
};
type ToolResult = { isError: boolean };
type Access = {
  systemStatus(): Promise<Record<string, unknown>>;
  applications(): Promise<{ allowedApps: readonly Application[] }>;
  revoke(id: string): Promise<void>;
  openSettings(permission: Permission, lang: string): Promise<void>;
  requestPermission(permission: Permission, lang: string): Promise<unknown>;
};
type Settings = {
  describe(): { ns: string; value: { enabled?: boolean }; revision: number }[];
  update(ns: string, value: { enabled: boolean }, revision: number): Promise<void>;
};
export interface PermissionContext {
  get(name: "cuaAccess"): Access | undefined;
  get(name: "settings"): Settings | undefined;
  get(name: "systemPrompt"): {
    getSectionOrder(name: "TOOL_COMPUTER_USE"): number;
    section(section: { name: string; order: number; text(ctx: { session?: { id: string } }): string }): () => void;
  } | undefined;
  on(event: "settings/document-updated", listener: (ns: string, revision: number) => void): () => void;
  on(event: "cua/operation-submit", listener: (entry: { sessionId: string; target?: { appName: string } }) => void): () => void;
  on(event: "tools/execute", listener: (exec: Execution, next: () => Promise<ToolResult>) => Promise<ToolResult>,
     config?: { prepend: boolean }): () => void;
  effect(install: () => () => void): () => void;
}

// 入口闭包不引用其他模块。发行版的服务端会将这些 TypeScript 类型擦除，再直接提供给 Cordis。
export function installPermissionBridge(ctx: PermissionContext, platform: Platform, port: Pick<NodeJS.Process, "on" | "off" | "send" | "connected">) {
  type Grant = { sessionId: string; stop: AbortController };
  const topic = "deepseek-bot/computer";
  const inspect = new Set(["screenshot", "getState"]);
  const query = new Set(["getCapabilities", "listApps", "findApps", "getApp", "listWindows", "listActions", "getActionSchema"]);
  const prepare = new Set(["launchApp", "activate", "show"]);
  const change = new Set(["performAction", "invoke", "setValue", "selectText", "typeText", "paste", "pressKey",
    "mouseMove", "drag", "scroll", "click"]);
  let grant: Grant | undefined;
  const recent = new Map<string, number>();
  let phase: NativeStatus["phase"] = "idle";
  let target: string | undefined;
  let lastObserved = 0;
  let operations: Promise<void> = Promise.resolve();
  let commands: Promise<void> = Promise.resolve();
  let closed = false;
  const object = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const refuse = () => new Error("请在当前电脑的计算机面板中确认 DSH 操作授权。浏览器任务请优先使用内置浏览器。");
  const forget = () => {
    const prior = grant;
    grant = undefined;
    recent.clear();
    phase = "idle";
    target = undefined;
    lastObserved = 0;
    prior?.stop.abort();
  };
  const current = (g: Grant | undefined, sessionId: string | undefined): g is Grant =>
    !!g && g === grant && sessionId === g.sessionId && !closed && port.connected && !g.stop.signal.aborted;
  const settings = () => ctx.get("settings");
  const entry = () => settings()?.describe().find(item => item.ns === "ui-cua");
  async function toggle(enabled: boolean) {
    const row = entry();
    const service = settings();
    if (!row || !service) throw refuse();
    if (row.value.enabled !== enabled) await service.update("ui-cua", { enabled }, row.revision);
    if (entry()?.value.enabled !== enabled) throw refuse();
  }
  const native = () => ctx.get("cuaAccess");
  async function permissions(access: Access) {
    const obs = await access.systemStatus();
    if (obs.platform === "darwin" && platform === "macos") {
      const accessibility = obs.accessibility === true, screenRecording = obs.screenRecording === true;
      return { accessibility, screenRecording, ready: accessibility && screenRecording };
    }
    if (obs.platform === "windows" && platform === "windows") {
      const sessionLocked = typeof obs.sessionLocked === "boolean" ? obs.sessionLocked : null;
      const captureAvailable = obs.captureAvailable === true;
      return { sessionLocked, captureAvailable, ready: sessionLocked === false && captureAvailable };
    }
    throw refuse();
  }
  async function applications(access: Access): Promise<Application[]> {
    const rows = (await access.applications()).allowedApps;
    return rows.filter(app => typeof app.name === "string" && /^[0-9a-f]{64}$/.test(app.id))
      .map(({ id, name }) => ({ id, name: name.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 100) }));
  }
  function disabled(): NativeStatus {
    return { enabled: false, ready: false, phase: "idle", applications: [] };
  }
  async function status(sessionId: string): Promise<NativeStatus> {
    const g = grant;
    if (!current(g, sessionId)) return disabled();
    const access = native();
    if (!access || entry()?.value.enabled !== true) {
      forget();
      return disabled();
    }
    const apps = await applications(access);
    const checks = await permissions(access).catch(() => ({ ready: false, unavailable: true }));
    if (!current(g, sessionId)) return disabled();
    const names = [...recent.entries()].filter(([, when]) => Date.now() - when <= 60_000).map(([name]) => name);
    return { enabled: true, phase, applications: apps, ...(names.length ? { recent: names } : {}), ...checks };
  }
  async function command(input: Command) {
    const { action, sessionId } = input;
    if (closed || !port.connected || !sessionId || (grant && grant.sessionId !== sessionId)) throw refuse();
    if (action === "status") return status(sessionId);
    if (platform === "other") throw refuse();
    if (action === "enable") {
      if (!grant) {
        await toggle(true);
        // 运行时组会在设置变更后异步挂载平台驱动。
        for (let n = 0; !native() && n < 80 && !closed; n++) await new Promise(resolve => setTimeout(resolve, 50));
        if (closed || !port.connected || !native()) throw refuse();
        grant = { sessionId, stop: new AbortController() };
        phase = "observe";
      }
      return status(sessionId);
    }
    const access = native();
    if (!current(grant, sessionId) || !access) throw refuse();
    if (action === "disable" || action === "revoke") {
      forget();
      try {
        if (action === "revoke") {
          if (!(await applications(access)).some(app => app.id === input.id)) throw refuse();
          await access.revoke(input.id);
          if ((await applications(access)).some(app => app.id === input.id)) throw refuse();
        }
      } finally {
        // 单独 revoke 只清除已保存的许可，卸载驱动同时使当前活动句柄失效。
        await toggle(false);
        await operations;
      }
      return disabled();
    }
    if (platform !== "macos" || (action !== "request" && action !== "open")) throw refuse();
    if (input.permission !== "accessibility" && input.permission !== "screenRecording") throw refuse();
    if (action === "request") await access.requestPermission(input.permission, "zh");
    else await access.openSettings(input.permission, "zh");
    return status(sessionId);
  }
  // 从原生 DSH 设置停用也必须中止在途操作。再次打开设置不会恢复旧会话授权。
  const removeSettings = ctx.on("settings/document-updated", ns => {
    if (!grant || ns !== "ui-cua") return;
    try {
      if (entry()?.value.enabled !== true) forget();
    } catch { forget(); }
  });
  // 只暂存 DSH 通过应用权限核验后的应用显示名。忽略原始操作、按键、截图和全部准备事件。
  const removeActivity = ctx.on("cua/operation-submit", ({ sessionId, target }) => {
    if (!target || !current(grant, sessionId) || typeof target.appName !== "string") return;
    const name = target.appName.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 100);
    if (!name) return;
    recent.delete(name);
    recent.set(name, Date.now());
    if (recent.size > 10) recent.delete(recent.keys().next().value!);
  });
  // 每个执行器维持独立的临时窗口标识。等待审批中的调用与排队调用都必须响应撤销。
  const remove = ctx.on("tools/execute", async (exec, next) => {
    if (exec.name !== "cua" && exec.name !== "cua_run_code") return next();
    const g = grant;
    const session = exec.agent?.id;
    if (!current(g, session)) throw refuse();
    const original = exec.signal;
    const signal = AbortSignal.any([original, g.stop.signal]);
    const run = async () => {
      signal.throwIfAborted();
      const access = native();
      const before = entry();
      if (!access || !current(g, session) || !before?.value.enabled || !(await permissions(access)).ready) throw refuse();
      signal.throwIfAborted();
      // Cordis 每次读取服务都会创建新的代理，需复核启用状态和设置版本。
      const after = entry();
      if (!current(g, session) || !native() || !after?.value.enabled || before.revision !== after.revision) throw refuse();
      exec.signal = signal;
      try {
        // 脚本内部会重新派发每个 cua 操作。外层不能抢占内层的锁。
        if (exec.name === "cua_run_code") return await next();
        const args = object(exec.arguments), params = object(args.params);
        const method = typeof args.method === "string" ? args.method : "";
        // 阻止未授权的系统级输入和需要额外释放动作的按键持有。
        if (params.useSystemInput === true || (!inspect.has(method) && !prepare.has(method) && !change.has(method) && !query.has(method))) {
          throw new Error("此操作不在当前会话的桌面授权范围内。");
        }
        const surface = typeof params.appHandle === "string" && params.appHandle
          ? JSON.stringify([params.appHandle, params.windowId ?? null]) : undefined;
        if (change.has(method)) {
          if (!surface || surface !== target || phase !== "operate" || Date.now() - lastObserved > 30_000) {
            throw new Error("请先观察目标窗口，操作后重新读取同一窗口核对结果。");
          }
          phase = "verify";
        }
        if (prepare.has(method)) {
          if (phase === "verify") throw new Error("请先核对上一次操作的结果。");
          phase = "observe";
          target = undefined;
        }
        if (inspect.has(method)) {
          if (!surface || (phase === "verify" && target !== surface)) throw new Error("请读取刚才操作的窗口以核对结果。");
          if (phase !== "verify") phase = "observe";
        }
        const result = await next();
        signal.throwIfAborted();
        if (inspect.has(method) && !result.isError && current(g, session)) {
          target = surface;
          lastObserved = Date.now();
          phase = "operate";
        }
        return result;
      } finally { exec.signal = original; }
    };
    if (exec.name === "cua_run_code") return run();
    const scheduled = operations.then(run);
    operations = scheduled.then(() => {}, () => {});
    return scheduled;
  }, { prepend: true });
  const onCommand = (value: unknown) => {
    const data = object(value);
    const request = data.request;
    if (data.topic !== topic || typeof request !== "string" || !request || closed) return;
    const input = object(data.input) as unknown as Command;
    const reply = (state?: NativeStatus) => {
      if (!port.connected || closed) return;
      port.send?.({ topic, request, state }, () => {});
    };
    const pending = commands.then(() => command(input));
    commands = pending.then(reply, () => { forget(); reply(); });
  };
  // 断开父进程后仍须拒绝工具，直到 DSH 整体退出。
  const disconnect = () => { closed = true; forget(); };
  const prompt = ctx.get("systemPrompt");
  const removeGuidance = prompt?.section({
    name: "deepseek-bot-computer-policy",
    order: prompt.getSectionOrder("TOOL_COMPUTER_USE"),
    text: ({ session }) => current(grant, session?.id)
      ? "网页任务优先使用内置浏览器。桌面任务先读取目标窗口，再操作，随后重新读取同一窗口核对结果。请勿使用系统级输入、持续按键或绕过系统和应用授权。"
      : "",
  });
  const dispose = () => {
    disconnect();
    port.off("disconnect", disconnect);
    port.off("message", onCommand);
    remove();
    removeActivity();
    removeSettings();
    removeGuidance?.();
  };
  port.on("message", onCommand);
  port.on("disconnect", disconnect);
  ctx.effect(() => dispose);
}

export const computerPluginSource = (platform: Platform) => [
  'export const name = "deepseek-bot-computer";',
  'export const inject = ["sessionController", "workspaceRegistry"];',
  'export function apply(ctx) {',
  '  (' + installPermissionBridge.toString() + ')(ctx, ' + JSON.stringify(platform) + ', process);',
  '}',
].join("\n");
