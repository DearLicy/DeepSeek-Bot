import { z } from "zod";
import type { DshBundles } from "../../../shared/dsh-bundles.ts";
import type { RequestAuth } from "../../request-auth.ts";
import { MANAGED_PACKAGES } from "../../engine-versions.ts";
import { PASS, type RouteHandler } from "../../routes/pass.ts";
import type { WorkSession } from "../sessions.ts";
import type { WorkSettings } from "../preferences.ts";
import { findBundleProfile } from "./bridge.ts";
import { BundleError, npmName, npmVersion, sha } from "./source.ts";
import { createBundleStore } from "./store.ts";

const sessionId = z.string().min(1).max(256).regex(/^[a-zA-Z0-9._:-]+$/);
const approved = z.literal(true);
const input = z.union([
  z.object({ sessionId, action: z.literal("inspect"), spec: z.string().trim().min(1).max(315) }).strict(),
  z.object({ sessionId, action: z.literal("install"), confirmation: z.string().uuid(), sha256: sha, approved }).strict(),
  z.object({ sessionId, action: z.enum(["enable", "disable", "remove", "rollback"]), name: npmName, version: npmVersion, approved }).strict(),
]);

type Access = {
  allowed(auth: RequestAuth): boolean;
  canEdit(auth: RequestAuth, bot: string, thread: string): boolean;
  current(bot: string, thread: string): WorkSession | undefined;
  busy(bot: string, thread: string): boolean;
  settings: Pick<WorkSettings, "read" | "revision">;
  profile?: typeof findBundleProfile;
  fetcher?: typeof fetch;
};

const base = { profile: "web" as const, runtime: MANAGED_PACKAGES.dsh.version };
const changed = () => new BundleError("工作会话、设备或授权已变化，请刷新后重新确认。");

export function createBundleRoutes(deps: Access): RouteHandler {
  const manage = createBundleStore(deps.fetcher);
  const find = deps.profile ?? findBundleProfile;
  return async ({ path, method, auth, req, res, json, readBody }) => {
    const match = path.match(/^\/api\/work\/bots\/([A-Za-z0-9_-]{1,128})\/threads\/([A-Za-z0-9_-]{1,128})\/bundles$/);
    if (!match) return PASS;
    res.setHeader("cache-control", "private, no-store");
    const [, bot, thread] = match;
    const allowed = () => auth.scopes.includes("admin") && (auth.kind === "session" ? auth.via !== "ticket"
      : auth.trust !== "service" && !auth.companionDevice && (auth.desktopViewer || auth.desktopMain)) &&
      deps.allowed(auth) && deps.canEdit(auth, bot, thread);
    if (!allowed()) return json(res, 403, { error: "仅限已授权的工作设备所有者管理 DSH 原生插件。" });
    if (method !== "POST" && method !== "GET") return json(res, 405, { error: "请使用查看或管理插件操作。" });
    const rev = deps.settings.revision(bot, thread);
    const original = deps.current(bot, thread);
    const session = original?.sessionId;
    const current = () => {
      if (!allowed() || !session || !rev || rev === "expired" || rev !== deps.settings.revision(bot, thread)) return;
      const row = deps.current(bot, thread);
      const settings = deps.settings.read(bot, thread, "");
      if (!row?.workspaceId || row.sessionId !== session || row.requestId !== original?.requestId ||
          row.botId !== bot || row.threadId !== thread || row.engine !== "dsh" || settings.engine !== "dsh" ||
          !settings.confirmed || settings.mode === "chat" || settings.workspace !== row.workspace) return;
      return find(row);
    };
    const profile = current();
    if (!profile || !session) {
      if (method === "POST") return json(res, 409, { error: changed().message });
      return json(res, 200, { ...base, ready: false, bundles: [],
        message: "请先选择 DSH，确认工作区并在该会话完成一次工作，然后刷新。" } satisfies DshBundles);
    }
    const guard = () => {
      if (current() !== profile) throw changed();
      if (method === "POST" && deps.busy(bot, thread)) throw new BundleError("请等待当前工作结束再管理插件。");
    };
    try {
      const body = method === "POST" ? input.safeParse(await readBody(req, 2048)) : undefined;
      if (body && !body.success) return json(res, 400, { error: "插件操作缺少必要信息或明确确认。" });
      if (body && body.data.sessionId !== session) throw changed();
      guard();
      const binding = JSON.stringify([auth.kind, auth.kind === "session" ? auth.session.id : "desktop", bot, thread,
        profile.workspace, profile.workspaceId, session, rev, original?.requestId]);
      const result = await profile.exclusive(() => manage(profile, binding, guard, body?.data));
      guard();
      return json(res, 200, { ...base, ready: true, workspace: profile.workspace, sessionId: session, ...result } satisfies DshBundles);
    } catch (error) {
      if (error instanceof BundleError) return json(res, error.status, { error: error.message });
      return json(res, 409, { error: "无法确认 DSH 插件状态，请在原生插件页核对后重试。" });
    }
  };
}
