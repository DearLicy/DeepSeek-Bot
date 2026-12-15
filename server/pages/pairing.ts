import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import { WELCOME_VERSION } from "../../electron/onboarding-record.mjs";
import type { WireBot } from "../../shared/wire.ts";
import { json, onJsonBody, onParsedBody, readBody } from "../harness/http.ts";
import { pageSize, type messagePages } from "../host/message-pages.ts";
import { isSameOrigin, requestOrigin, requestSource, type RequestAuth, type RequestAuthResult } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/pass.ts";
import { formatPairingCode, type PagesGrant, type SessionRecord, type SessionRegistry } from "../sessions.ts";
import type { WorkSettings } from "../work/preferences.ts";
import { createCode, pagesBody, pagesFileMessage, pagesRoute, pagesWorkAllowed, redeemCode, registerPagesRequest } from "./pair-access.ts";
import { pagesBot, pagesFrame, pagesInstances, pagesMessage, pagesQueues, pagesReply } from "./projection.ts";

type Dependencies = {
  enabled: boolean;
  sessions: SessionRegistry;
  settings: Pick<WorkSettings, "revision" | "signal">;
  canEdit(auth: RequestAuth, bot: string, thread: string): boolean;
  bot(bot: string, thread: string): WireBot | undefined;
  messagePage: ReturnType<typeof messagePages>["messagePage"];
  queues(): Record<string, unknown>;
  cursor(): string;
  env?: Pick<NodeJS.ProcessEnv, "DEEPSEEK_BOT_SERVER_ORIGIN" | "DEEPSEEK_BOT_PAGES_ORIGIN">;
};

const codeLife = 120_000;
const exchangePath = "/api/pages/exchange";
const sessionPath = "/api/pages/session";
const acceptedHeaders = ["authorization", "content-type", "accept", "last-event-id", "x-omb-background"];
const secureOrigin = (input?: string) => {
  if (!input || !/^https:\/\/[^/?#\\\s@]+\/?$/i.test(input)) return;
  try {
    const url = new URL(input);
    if (url.hostname && !url.hostname.includes("*") && !url.username && !url.password) return url.origin;
  } catch { /* 未配置有效来源，保持关闭。 */ }
};
const error = (res: ServerResponse, status: number, text: string) => json(res, status, { error: text });
const privateReply = (res: ServerResponse) => {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Authorization");
};
const isJson = (req: IncomingMessage) => /^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "");
const sessionInfo = ({ id, label, createdAt, lastSeenAt, expiresAt }: SessionRecord, grant: PagesGrant) =>
  ({ id, label, createdAt, lastSeenAt, expiresAt, botId: grant.botId, threadId: grant.threadId, view: grant.view });

export function createPagesPairing(deps: Dependencies) {
  const { sessions, settings, env = process.env } = deps;
  const origin = secureOrigin(env.DEEPSEEK_BOT_PAGES_ORIGIN);
  const server = secureOrigin(env.DEEPSEEK_BOT_SERVER_ORIGIN);
  const available = Boolean(deps.enabled && origin && server && server !== origin);

  function active(grant: PagesGrant) {
    return available && grant.origin === origin && grant.server === server &&
      settings.revision(grant.botId, grant.threadId) === grant.revision && Boolean(deps.bot(grant.botId, grant.threadId));
  }

  function readSession(session: SessionRecord) {
    return Boolean(session.pages && session.scopes.length === 1 && session.scopes[0] === "client" &&
      sessions.isLive(session.id) && active(session.pages));
  }

  // 只有服务自己的已登录管理员可以发码。网页签发的设备没有再次配对或管理其他设备的权限。
  const route: RouteHandler = async ({ req, res, path, auth, method }) => {
    if (!path.startsWith("/api/pages/")) return PASS;
    privateReply(res);
    const owner = () => deps.enabled && isSameOrigin(req) &&
      auth.kind === "session" && auth.via !== "ticket" && auth.scopes.includes("admin") &&
      !auth.session.pages && !auth.session.installation && sessions.isLive(auth.session.id);
    if (!owner()) return error(res, 403, "请由个人服务上的管理员操作。");
    if (path === "/api/pages/devices" && method === "GET") {
      const devices = sessions.list().flatMap(({ id }) => {
        const row = sessions.record(id);
        return row?.pages ? [sessionInfo(row, row.pages)] : [];
      });
      return json(res, 200, { enabled: available, ...(available ? { origin, server } : {}), devices });
    }
    if (path === "/api/pages/codes" && method === "POST") {
      if (!available || !server || !origin) return error(res, 409, "请先在个人服务中启用网页配对并设置 HTTPS 来源。");
      if (!isJson(req)) return error(res, 415, "请使用 JSON 提交。");
      const parsed = createCode.safeParse(await readBody(req, 2048));
      if (!parsed.success) return error(res, 400, "请选择需要授权的助手和会话。");
      const { botId, threadId, view } = parsed.data;
      if (!owner() || !deps.canEdit(auth, botId, threadId) || !deps.bot(botId, threadId)) {
        return error(res, 403, "请在有权管理的个人会话中配对。");
      }
      const revision = settings.revision(botId, threadId);
      if (!revision || revision === "expired") return error(res, 409, "请先在个人服务中确认工作引擎和目录。");
      const opened = sessions.openPairing({ label: "网页设备", ttlMs: codeLife },
        { origin, server, botId, threadId, revision, view });
      return json(res, 200, { code: formatPairingCode(opened.code), expiresAt: opened.expiresAt, origin, server });
    }
    const id = path.match(/^\/api\/pages\/devices\/([\da-f-]{36})$/i)?.[1];
    if (id && method === "DELETE") {
      if (!sessions.record(id)?.pages || !sessions.revoke(id)) return error(res, 404, "找不到该网页设备。");
      return json(res, 200, { ok: true });
    }
    return error(res, 404, "未找到该配对操作。");
  };

  async function exchange(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "POST" || req.headers.authorization || !isJson(req)) {
      return error(res, 400, "请使用短码配对。");
    }
    const parsed = redeemCode.safeParse(await readBody(req, 2048));
    if (!parsed.success) return error(res, 400, "请检查配对码。");
    const redeemed = sessions.exchange({ ...parsed.data, source: requestSource(req), userAgent: req.headers["user-agent"] }, active);
    if (!redeemed.ok) return error(res, redeemed.status, redeemed.status === 429
      ? "配对次数过多，请稍后重试。" : "配对码无效、已经使用或已过期，请重新获取。");
    const session = sessions.record(redeemed.session.id);
    if (!session?.pages || !readSession(session)) {
      sessions.revoke(redeemed.session.id);
      return error(res, 401, "工作区授权已失效。");
    }
    return json(res, 200, { ...sessionInfo(session, session.pages), token: redeemed.token });
  }

  // 必须在常规会话解析之前调用。保留通用接口的同源规则，通过此分支的请求仅有白名单里的能力。
  async function before(req: IncomingMessage, res: ServerResponse, url: URL): Promise<RequestAuthResult | "handled" | undefined> {
    const path = url.pathname;
    if (!path.startsWith("/api/") || (path !== exchangePath && (!available || req.headers.origin !== origin))) return;
    privateReply(res);
    const deny = (status: number, message: string) => {
      error(res, status, message);
      return "handled" as const;
    };
    if (!available || !origin || req.headers.origin !== origin || requestOrigin(req) !== server ||
      req.headers["x-forwarded-proto"] !== "https" || req.headers.upgrade ||
      req.headers.cookie || url.username || url.password) {
      return deny(403, "仅允许已配置的 HTTPS 网页来源和个人服务。");
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    if (req.method === "OPTIONS") {
      const verb = req.headers["access-control-request-method"];
      const headers = String(req.headers["access-control-request-headers"] ?? "").split(",").map(h => h.trim().toLowerCase()).filter(Boolean);
      if (typeof verb !== "string" || !["GET", "POST", "DELETE"].includes(verb) || headers.some(h => !acceptedHeaders.includes(h))) {
        return deny(403, "该网页请求不在允许范围。");
      }
      res.setHeader("Access-Control-Allow-Headers", acceptedHeaders.join(", "));
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE");
      res.setHeader("Access-Control-Max-Age", "300");
      res.writeHead(204);
      res.end();
      return "handled";
    }
    if (Array.from(url.searchParams.keys()).some(key => /ticket|token|credential|authorization|cookie|key|code/i.test(key))) {
      return deny(400, "请勿在地址中传入凭据。");
    }
    if (path === exchangePath) {
      await exchange(req, res);
      return "handled";
    }
    const bearer = req.headers.authorization?.match(/^Bearer (omb_sess_[\w-]{43})$/)?.[1];
    const session = sessions.authenticate(bearer, true);
    const scope = session?.pages;
    if (!session || !scope || !readSession(session)) {
      if (session?.pages) sessions.revoke(session.id);
      return deny(401, "网页设备或工作区授权已失效，请重新配对。");
    }
    const method = req.method ?? "GET";
    if (!pagesRoute(scope, method, path)) return deny(403, "此设备只能访问配对的工作会话。");
    if (method === "POST" && !isJson(req)) return deny(415, "请使用 JSON 提交。");
    if (path !== "/api/events") sessions.renew(session.id);
    if (path === sessionPath) {
      if (method === "DELETE") {
        sessions.revoke(session.id);
        json(res, 200, { ok: true });
      } else json(res, 200, sessionInfo(session, scope));
      return "handled";
    }
    const auth: RequestAuth = { kind: "session", via: "bearer", session, scopes: ["client"] };
    const valid = () => readSession(session);
    registerPagesRequest(auth, valid);
    const { botId, threadId } = scope;
    if (method === "POST") onParsedBody(req, body => {
      if (!valid()) return { status: 401, error: "设备授权已失效。" };
      return pagesBody(scope, path, body) ? null : { status: 403, error: "请在已授权的工作会话中提交此操作。" };
    });

    if (pagesFileMessage(scope, path)) {
      if (url.search || req.headers.range) return deny(403, "仅允许保存当前消息的完整工作成果。");
      res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
      // 已开始传输时立即中断。尚未开始时，文件路由会在打开副本后再次核对授权。
      const signal = settings.signal(scope.revision);
      const abort = () => { if (res.headersSent && !res.writableEnded) res.destroy(); };
      const off = sessions.onSessionRevoked(id => { if (id === session.id) abort(); });
      signal.addEventListener("abort", abort, { once: true });
      res.once("close", () => {
        signal.removeEventListener("abort", abort);
        off();
      });
    } else if (path === "/api/threads/" + threadId + "/messages" || path === "/api/bots/" + botId + "/messages") {
      onJsonBody(res, value => valid() ? pagesReply(scope, value) : { error: "设备授权已失效。" });
    } else if (path === "/api/events") {
      const signal = settings.signal(scope.revision);
      const end = () => { if (!res.writableEnded) res.end(); };
      signal.addEventListener("abort", end, { once: true });
      res.once("close", () => signal.removeEventListener("abort", end));
      // 不为网页设备启用屏幕共享、桌面窗口或其他会话的分页订阅。
      url.searchParams.set("screens", "off");
      url.searchParams.delete("window");
      url.searchParams.delete("threads");
    } else if (path === "/api/bots" || path === "/api/bots/" + botId || path === "/api/instances") {
      const source = deps.bot(botId, threadId);
      const bot = source && pagesBot(scope, source);
      if (!bot) return deny(404, "已配对的会话不可用。");
      if (path === "/api/instances") {
        onJsonBody(res, value => valid() ? pagesInstances(bot.modelSelection, value) : { instances: [] });
      } else {
        const limit = pageSize(url.searchParams.get("messages"));
        if (limit === null) return deny(400, "请输入有效的消息数量。");
        const page = deps.messagePage(threadId, limit ?? 200);
        const shown = { ...bot, ...page, messages: page.messages.map(message => pagesMessage(scope, message)) };
        json(res, 200, path === "/api/bots" ? {
          cursor: deps.cursor(), selectedId: botId, bots: [shown],
          botQueuedMessages: pagesQueues(scope, deps.queues()),
          sections: [], groups: [], computerControl: {}, departmentMeta: {},
        } : { bot: shown });
        return "handled";
      }
    } else if (path === "/api/config") {
      onJsonBody(res, value => {
        const config = value as { deepseek?: { configured?: boolean }; openaiCompat?: { configured?: boolean } };
        return {
          deepseek: { configured: Boolean(config.deepseek?.configured) },
          openaiCompat: { configured: Boolean(config.openaiCompat?.configured) },
          profile: { name: "", email: "", aboutMe: "" },
          onboarding: { completedAt: new Date(session.createdAt).toISOString(), version: WELCOME_VERSION, reelSeen: true, hintsSeen: [] },
          language: "zh-CN", edition: { edition: "oss", features: [] }, signIn: { admins: [], members: [] },
          rooms: { turnTimeoutMinutes: 10 }, box: { configured: false }, vps: { configured: false, sshAlias: "" },
          localVm: { mode: "shared", maxInstances: 0 }, composio: { configured: false, mode: "unavailable" },
          browserEngine: { kind: "unavailable", reason: "请在个人服务中操作。", installable: false },
          features: { skillAuthoring: false, browser: false, sharedComputers: false },
          privacy: { offTheGrid: true, usageData: false, dailyCheckin: false },
        };
      });
    } else if (path === "/api/work/bots/" + botId + "/threads/" + threadId) {
      onJsonBody(res, value => {
        const result = value as { workspace?: string };
        return result.workspace ? { ...result, workspace: basename(result.workspace) } : result;
      });
    }
    return { auth, status: 401, error: "" };
  }

  function frame(session: SessionRecord, raw: string): string | null {
    if (!session.pages || !readSession(session)) return null;
    const selected = pagesFrame(session.pages, JSON.parse(raw));
    return selected ? JSON.stringify(selected) : null;
  }

  return {
    route, before, frame,
    allowed: (auth: RequestAuth) => auth.kind === "session" && Boolean(auth.session.pages &&
      pagesWorkAllowed(auth, auth.session.pages.botId, auth.session.pages.threadId)),
    canEdit: pagesWorkAllowed,
  };
}
