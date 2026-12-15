import { z } from "zod";
import type { RequestAuth } from "../../request-auth.ts";
import { PASS, type RouteHandler } from "../../routes/pass.ts";
import type { WorkSession } from "../sessions.ts";
import type { WorkSettings } from "../preferences.ts";
import { findComputer } from "./index.ts";

const sessionId = z.string().min(1).max(256).regex(/^[a-zA-Z0-9._:-]+$/);
const input = z.union([
  z.object({ sessionId, action: z.enum(["enable", "disable"]) }).strict(),
  z.object({ sessionId, action: z.enum(["request", "open"]), permission: z.enum(["accessibility", "screenRecording"]) }).strict(),
  z.object({ sessionId, action: z.literal("revoke"), id: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
]);

type Access = {
  allowed(auth: RequestAuth): boolean;
  canEdit(auth: RequestAuth, bot: string, thread: string): boolean;
  current(bot: string, thread: string): WorkSession | undefined;
  settings: Pick<WorkSettings, "read" | "revision">;
};

export function createWorkComputerRoutes(deps: Access): RouteHandler {
  return async ({ auth, method, path, url, json, req, res, readBody }) => {
    const match = path.match(/^\/api\/work\/bots\/([A-Za-z0-9_-]{1,128})\/threads\/([A-Za-z0-9_-]{1,128})\/computer$/);
    if (!match) return PASS;
    res.setHeader("cache-control", "private, no-store");
    const denied = () => json(res, 403, { error: "请在运行该会话的电脑上确认授权。" });
    const changed = () => json(res, 409, { error: "会话或设备状态已变化，请刷新后确认。" });
    const [, bot, thread] = match;
    const authorized = () => auth.kind === "loopback" && auth.desktopViewer === true && !auth.companionDevice &&
      auth.trust !== "service" && deps.allowed(auth) && deps.canEdit(auth, bot, thread);
    if (!authorized()) return denied();
    if (method !== "GET" && method !== "POST") return json(res, 405, { error: "请使用查看或变更权限操作。" });
    const before = deps.settings.revision(bot, thread);
    const parsed = method === "GET"
      ? z.object({ sessionId, action: z.literal("status") }).safeParse({ sessionId: url.searchParams.get("sessionId"), action: "status" })
      : input.safeParse(await readBody(req, 2048));
    if (!parsed.success) return json(res, 400, { error: "计算机授权请求无效。" });
    const command = parsed.data;
    function currentProfile() {
      if (!authorized() || !before || before === "expired" || before !== deps.settings.revision(bot, thread)) return;
      const settings = deps.settings.read(bot, thread, "");
      const current = deps.current(bot, thread);
      if (!current || current.engine !== "dsh" || current.botId !== bot || current.threadId !== thread ||
          current.sessionId !== command.sessionId || settings.engine !== "dsh" || settings.mode === "chat" ||
          !settings.confirmed || settings.workspace !== current.workspace) return;
      return findComputer(current);
    }
    const profile = currentProfile();
    if (!profile) return changed();
    try {
      const result = await profile.execute(command);
      if (profile !== currentProfile()) {
        if (result.enabled) await profile.execute({ sessionId: command.sessionId, action: "disable" }).catch(() => {});
        return changed();
      }
      return json(res, 200, result);
    } catch { return changed(); }
  };
}
