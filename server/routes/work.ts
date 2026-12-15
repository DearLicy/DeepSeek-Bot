import { timingSafeEqual } from "node:crypto";
import { isLoopbackHost, isProxied, type RequestAuth } from "../request-auth.ts";
import type { WorkSession } from "../work/sessions.ts";
import { createWorkComputerRoutes } from "../work/computer/routes.ts";
import { createBundleRoutes } from "../work/bundles/routes.ts";
import { preferencesSchema, type WorkSettings } from "../work/preferences.ts";
import {
  isManagedEngineId, managedEngineStatus, installManagedEngine, cancelManagedEngineInstall,
} from "../work/installer.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

interface WorkRouteDeps {
  allowed(auth: RequestAuth): boolean;
  canEdit(auth: RequestAuth, bot: string, thread: string): boolean;
  host(): string;
  proposed(bot: string, thread: string): string;
  busy(bot: string, thread: string): boolean;
  current(bot: string, thread: string): WorkSession | undefined;
  progress?(row: WorkSession): unknown;
  viewToken(): string | undefined;
  view(bot: string, thread: string, row: WorkSession): Promise<string>;
  settings: WorkSettings;
  engineStatus?: typeof managedEngineStatus;
  install?: typeof installManagedEngine;
  cancel?: typeof cancelManagedEngineInstall;
}

function isDesktopRequest(ctx: RouteContext, expected: string | undefined) {
  const { req, auth } = ctx;
  const token = req.headers["x-deepseek-work-view"];
  if (!expected || typeof token !== "string" || token.length !== expected.length || !/^[a-zA-Z0-9_-]{43}$/.test(token)) return false;
  return auth.kind === "loopback" && auth.trust !== "service" && auth.desktopMain === true &&
    !isProxied(req) && isLoopbackHost(req.headers.host) && timingSafeEqual(Buffer.from(expected), Buffer.from(token));
}

function identity(value: string) {
  try {
    const decoded = decodeURIComponent(value);
    if (decoded && decoded !== "." && decoded !== ".." && decoded.length <= 256 && !/[\\/\p{Cc}]/u.test(decoded)) return decoded;
  } catch { /* 非法编码不进入会话索引 */ }
}

export function createWorkRoutes(deps: WorkRouteDeps): RouteHandler {
  const computer = createWorkComputerRoutes(deps);
  const bundles = createBundleRoutes(deps);
  const engines = () => ({ engines: (["dsh", "codex", "claude"] as const).map(id => (deps.engineStatus ?? managedEngineStatus)(id)) });
  return async ctx => {
    const { req, res, path, method, json, auth, readBody } = ctx;
    if (!path.startsWith("/api/work/")) return PASS;
    if (path.endsWith("/computer")) return computer(ctx);
    if (path.endsWith("/bundles")) return bundles(ctx);
    res.setHeader("cache-control", "private, no-store");
    const error = (status: number, message: string) => json(res, status, { error: message });
    if (!deps.allowed(auth)) return error(403, "只有已授权的设备所有者可以使用工作引擎。");
    if (path === "/api/work/engines") {
      if (method !== "GET") return error(405, "请使用读取操作。");
      return json(res, 200, engines());
    }
    const engine = path.match(/^\/api\/work\/engines\/([^/]+)\/(install|cancel)$/);
    if (engine) {
      if (method !== "POST") return error(405, "请提交引擎操作。");
      const id = engine[1];
      if (!isManagedEngineId(id)) return error(404, "未找到指定的内置引擎。");
      try {
        if (engine[2] === "cancel") (deps.cancel ?? cancelManagedEngineInstall)(id);
        else await (deps.install ?? installManagedEngine)(id);
      } catch {
        return error(409, "未完成安装，请检查网络和可用空间，再重新安装。");
      }
      if (!deps.allowed(auth)) return error(403, "设备授权已失效。");
      return json(res, 200, engines());
    }
    const match = path.match(/^\/api\/work\/bots\/([^/]+)\/threads\/([^/]+)(\/view)?$/);
    if (!match) return PASS;
    const bot = identity(match[1]), thread = identity(match[2]);
    const denied = () => error(404, "找不到有权访问的工作会话。");
    if (!bot || !thread || !deps.canEdit(auth, bot, thread)) return denied();
    const authorized = () => deps.allowed(auth) && deps.canEdit(auth, bot, thread);
    if (match[3]) {
      if (method !== "POST" || !isDesktopRequest(ctx, deps.viewToken())) return denied();
      const row = deps.current(bot, thread);
      const settings = deps.settings.read(bot, thread, "");
      if (!row?.sessionId || row.engine !== "dsh" || !settings.confirmed ||
          settings.engine !== row.engine || settings.workspace !== row.workspace) return denied();
      try {
        const url = await deps.view(bot, thread, row);
        if (!authorized() || !isDesktopRequest(ctx, deps.viewToken()) ||
            deps.current(bot, thread)?.requestId !== row.requestId) return denied();
        return json(res, 200, { url, sessionId: row.sessionId });
      } catch { return error(409, "未能打开原生会话，请确认模型与工作区后重试。"); }
    }
    if (method === "PATCH") {
      const parsed = preferencesSchema.safeParse(await readBody(req, 16 * 1024));
      if (!parsed.success) return error(400, "请核对工作模式、引擎和目录。");
      if (!authorized()) return denied();
      if (deps.busy(bot, thread)) return error(409, "请先停止或等待当前工作完成。");
      const { mode, engine: id } = parsed.data;
      if (mode !== "chat" && !(deps.engineStatus ?? managedEngineStatus)(id).installed) {
        return error(409, "请先点击安装准备所选引擎。");
      }
      try { deps.settings.save(bot, thread, parsed.data); }
      catch { return error(409, "请确认设备并选择该设备上的可用工作目录。"); }
    } else if (method !== "GET") return error(405, "仅支持读取和保存工作设置。");
    const settings = deps.settings.read(bot, thread, deps.proposed(bot, thread));
    const row = deps.current(bot, thread);
    const current = row && settings.confirmed && row.engine === settings.engine && row.workspace === settings.workspace
      ? { engine: row.engine, phase: row.phase, sessionId: row.sessionId, model: row.model, delegation: deps.progress?.(row) } : undefined;
    return json(res, 200, { ...settings, host: deps.host(), ...(current ? { current } : {}) });
  };
}
