import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/pass.ts";
import type { WorkSettings } from "../work/preferences.ts";
import { workDigest, type WorkSession } from "../work/sessions.ts";
import { openReadonlyView, PreviewError, validSession, type ReadonlyView } from "./renderer.ts";

type PreviewDeps = {
  allowed(auth: RequestAuth): boolean;
  canEdit(auth: RequestAuth, botId: string, threadId: string): boolean;
  settings: Pick<WorkSettings, "read" | "revision" | "signal">;
  current(bot: string, thread: string): WorkSession | undefined;
  view(bot: string, thread: string, row: WorkSession): Promise<string>;
  secret(text: string): boolean;
  open?: typeof openReadonlyView;
  now?: () => number;
};

type ActiveView = {
  device: string;
  binding: string;
  id: string;
  expires: number;
  controller: AbortController;
  grant: AbortSignal;
  revoked: () => void;
  busy: boolean;
  updated: number;
  timer?: NodeJS.Timeout;
  opening?: Promise<ReadonlyView>;
  renderer?: ReadonlyView;
  endpoint?: string;
};

const sessionId = z.string().refine(validSession);
const request = z.union([
  z.object({ action: z.literal("open"), sessionId, confirm: z.literal(true) }).strict(),
  z.object({ action: z.enum(["frame", "close"]), sessionId, previewId: z.string().uuid() }).strict(),
]);
const windowMs = 5 * 60_000;
const inactiveMs = 30_000;
const maxViews = 2;
const routePattern = /^\/api\/work\/bots\/([\w-]{1,128})\/threads\/([\w-]{1,128})\/preview$/;

// 浏览器只收短时查看编号和 PNG。编号单独不可用，须随同原设备认证并逐帧核对会话和工作区。
export function createPagesWorkPreview(deps: PreviewDeps) {
  const active = new Map<string, ActiveView>();
  const closing = new Set<Promise<void>>();
  const now = deps.now ?? Date.now;
  let stopped = false;

  function stop(view: ActiveView) {
    if (active.get(view.device) !== view) return;
    active.delete(view.device);
    clearTimeout(view.timer);
    view.grant.removeEventListener("abort", view.revoked);
    view.controller.abort();
    const dispose = view.renderer?.close() ?? view.opening?.then(renderer => renderer.close());
    if (dispose) {
      const done = dispose.catch(() => {});
      closing.add(done);
      void done.finally(() => closing.delete(done));
    }
  }
  function revoke(id: string) {
    const owned = active.get(id);
    if (owned) stop(owned);
  }
  function arm(view: ActiveView, idle = inactiveMs) {
    clearTimeout(view.timer);
    view.timer = setTimeout(() => stop(view), Math.min(view.expires - now(), idle)).unref();
  }

  const route: RouteHandler = async ({ req, res, path, url, method, auth, json, readBody }) => {
    const match = path.match(routePattern);
    if (!match) return PASS;
    res.setHeader("cache-control", "private, no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    const deny = () => json(res, 403, { error: "此设备没有当前 DSH 会话的查看权限，请在原聊天中查看进度。" });
    const changed = () => json(res, 409, { error: "查看已结束，工作区或会话可能已变化，请重新确认。" });
    const unavailable = () => json(res, 409, { error: "暂时无法安全显示原生画面，请在原聊天中查看进度。" });
    if (method !== "POST" || url.search || auth.kind !== "session" || auth.via === "ticket" ||
        auth.session.token || auth.session.moveIn || stopped) return deny();
    if (process.env.DEEPSEEK_BOT_DSH_PREVIEW === "0") return unavailable();
    const [, bot, thread] = match;
    const device = auth.session.id;
    const grant = auth.session.pages;
    const allowed = () => !stopped && deps.allowed(auth) && deps.canEdit(auth, bot, thread)
      && (grant ? auth.via === "bearer" && grant.view === true && grant.botId === bot && grant.threadId === thread &&
        grant.revision === deps.settings.revision(bot, thread) : auth.scopes.includes("admin"));
    if (!allowed()) return deny();
    const input = request.safeParse(await readBody(req, 1_024).catch(() => undefined));
    if (!input.success) return json(res, 400, { error: "请确认查看当前工作会话。" });
    const action = input.data;
    if (!allowed()) return deny();
    const current = () => {
      if (!allowed()) return;
      const revision = deps.settings.revision(bot, thread);
      const settings = deps.settings.read(bot, thread, "");
      const row = deps.current(bot, thread);
      if (!revision || revision === "expired" || !settings.confirmed || settings.engine !== "dsh" || settings.mode === "chat" ||
          !row?.workspaceId || row.engine !== "dsh" || row.sessionId !== action.sessionId || settings.workspace !== row.workspace ||
          row.botId !== bot || row.threadId !== thread || !["running", "completed", "failed", "cancelled"].includes(row.phase)) return;
      return { row, revision, binding: workDigest([device, row.hostId, bot, thread, revision, row.workspace, row.workspaceId,
        row.requestId, row.sessionId, row.instanceId, row.model]) };
    };
    const selection = current();
    const existing = active.get(device);
    if (action.action === "open") {
      if (!selection) return changed();
      // 每台设备只可持有一个临时查看窗口。静止页面、断网与离开页面都回收浏览器。
      if (existing) stop(existing);
      if (active.size + closing.size >= maxViews) return json(res, 429, { error: "服务正在显示其他画面，请稍后再试。" });
      const binding = selection.binding;
      const view: ActiveView = {
        id: randomUUID(), device, binding, expires: now() + windowMs, controller: new AbortController(),
        busy: false, updated: 0, grant: deps.settings.signal(selection.revision), revoked: () => stop(view),
      };
      if (view.grant.aborted) return changed();
      active.set(device, view);
      view.grant.addEventListener("abort", view.revoked, { once: true });
      arm(view);
      return json(res, 200, { previewId: view.id, lifetimeMs: windowMs });
    }
    const view = existing;
    if (!view || view.id !== action.previewId) return changed();
    const live = () => active.get(device) === view && !view.controller.signal.aborted &&
      now() < view.expires && current()?.binding === view.binding;
    if (!selection || !live()) {
      stop(view);
      return changed();
    }
    if (action.action === "close") {
      stop(view);
      return json(res, 200, { closed: true });
    }
    if (view.busy || (view.updated && now() - view.updated < 500)) {
      return json(res, 429, { error: "正在刷新画面，请稍候。" });
    }
    view.busy = true;
    arm(view, 60_000);
    const disconnect = () => { if (!res.writableEnded) stop(view); };
    res.once("close", disconnect);
    try {
      // 与桌面入口共用模型和工作区验证。登录地址仅在宿主内使用，避免旧环境的画面复用到新授权。
      const login = await deps.view(bot, thread, selection.row);
      const endpoint = workDigest([login]);
      if (!live() || (view.endpoint && view.endpoint !== endpoint)) throw new Error();
      if (!view.renderer) {
        view.endpoint = endpoint;
        view.opening = (deps.open ?? openReadonlyView)({
          login, sessionId: action.sessionId, signal: view.controller.signal, secret: deps.secret,
        });
        view.renderer = await view.opening;
        view.opening = undefined;
        if (!live()) throw new Error();
      }
      const png = await view.renderer.frame();
      if (!live() || workDigest([await deps.view(bot, thread, selection.row)]) !== endpoint || !live()) throw new Error();
      view.updated = now();
      arm(view);
      res.writeHead(200, { "content-type": "image/png", "content-length": png.length });
      res.end(png);
    } catch (error) {
      stop(view);
      if (!res.destroyed && !res.headersSent && error instanceof PreviewError) {
        if (process.env.GITHUB_ACTIONS === "true" && error.stage) res.setHeader("x-dsb-view-check", error.stage);
        if (process.env.GITHUB_ACTIONS === "true" && error.counts) res.setHeader("x-dsb-view-counts", error.counts);
        return json(res, 409, { error: error.message + "请在原聊天中查看进度。" });
      }
      if (!res.destroyed && !res.headersSent) return unavailable();
    } finally {
      res.off("close", disconnect);
      view.busy = false;
    }
  };

  return {
    route, revoke,
    async close() {
      stopped = true;
      for (const view of active.values()) stop(view);
      await Promise.allSettled(closing);
    },
  };
}
