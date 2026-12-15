import { z } from "zod";
import type { RequestAuth } from "../request-auth.ts";
import type { PagesGrant } from "../sessions.ts";

// 只认当前 HTTP 请求上由网关注册的授权。保存在会话里的元数据不能单独作为工作凭据。
const requests = new WeakMap<RequestAuth, () => boolean>();
export function registerPagesRequest(auth: RequestAuth, active: () => boolean) {
  requests.set(auth, active);
}

export function pagesWorkAllowed(auth: RequestAuth, botId: string, threadId: string): boolean {
  if (auth.kind !== "session" || auth.via !== "bearer" || !auth.session.pages) return false;
  const scope = auth.session.pages;
  return scope.botId === botId && scope.threadId === threadId && requests.get(auth)?.() === true;
}

const id = z.string().regex(/^[\w-]{1,128}$/);
export const createCode = z.object({ botId: id, threadId: id, view: z.boolean().default(false) }).strict();
export const redeemCode = z.object({
  code: z.string().trim().min(1).max(56),
  label: z.string().trim().max(60).default("网页设备"),
}).strict();
const message = z.object({
  threadId: id, text: z.string().min(1).refine(value => !/<attached-(?:image|file|audio)\b/i.test(value)),
  sendId: id, replyToId: id.nullish(),
  followUp: z.enum(["queue", "steer", "restart"]).optional(),
}).strict();
const stop = z.object({ threadId: id, turnId: z.string().min(1).max(200).optional() }).strict();
const answer = z.object({
  requestId: z.string().regex(/^work-[0-9a-f]{32}$/),
  behavior: z.enum(["allow", "deny", "answer"]),
  message: z.string().max(16_384).optional(),
  always: z.literal(false).optional(),
  rememberCommand: z.literal(false).optional(),
}).strict();

const reads = new Set(["/api/auth/session", "/api/pages/session", "/api/bots", "/api/config", "/api/instances", "/api/events", "/api/work/engines"]);
const fileBody = z.object({ path: z.string().max(4096) }).strict();
export function pagesFileMessage(scope: PagesGrant, path: string) {
  const match = /^\/api\/threads\/([\w-]+)\/messages\/([\w-]{1,128})\/file$/.exec(path);
  return match?.[1] === scope.threadId ? match[2] : undefined;
}

// 独立于上游常规成员的能力列表。新增上游接口不会使已配对网页自动取得新权限。
export function pagesRoute(scope: PagesGrant, method: string, path: string): boolean {
  const bot = "/api/bots/" + scope.botId;
  const thread = "/api/threads/" + scope.threadId;
  const work = "/api/work/bots/" + scope.botId + "/threads/" + scope.threadId;
  if (method === "GET") return reads.has(path) || path === bot || path === work || path === thread + "/messages";
  if (method === "DELETE") return path === "/api/pages/session";
  if (method !== "POST") return false;
  return path === bot + "/messages" || path === bot + "/interrupt" || path === thread + "/respond" ||
    (scope.view && path === work + "/preview") || Boolean(pagesFileMessage(scope, path));
}

export function pagesBody(scope: PagesGrant, path: string, body: unknown): boolean {
  const messageId = pagesFileMessage(scope, path);
  if (messageId) {
    const value = fileBody.safeParse(body).data?.path;
    const prefix = "work-result/" + messageId + "/";
    // 这里只校验引用形状，下载路由还要回查持久化的原消息和授权版本。
    return Boolean(value?.startsWith(prefix) && value.length > prefix.length && !value.slice(prefix.length).includes("/"));
  }
  if (path.endsWith("/messages")) return message.safeParse(body).data?.threadId === scope.threadId;
  if (path.endsWith("/interrupt")) return stop.safeParse(body).data?.threadId === scope.threadId;
  if (path.endsWith("/respond")) return answer.safeParse(body).success;
  // 独立查看路由会核对自身二次授权、时限和会话。
  return path.endsWith("/preview") && scope.view;
}
