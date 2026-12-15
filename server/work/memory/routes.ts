import { z } from "zod";
import { memoryScopes } from "../../../shared/memory-scopes.ts";
import { MemoryStoreError } from "../../memory-store.ts";
import type { RequestAuth } from "../../request-auth.ts";
import { PASS, type RouteHandler } from "../../routes/pass.ts";
import { MEMORY_FILE_MAX_BYTES } from "../../workspace.ts";
import { NotesUnavailable, ScopedMemory, type MemorySource } from "./notes.ts";

const scope = z.enum(memoryScopes);
const revision = z.string().regex(/^[0-9a-f]{64}$/);
const channelId = z.string().regex(/^[\w-]{1,128}$/);
const change = z.union([
  z.object({ scope, revision, action: z.literal("save"), text: z.string().max(MEMORY_FILE_MAX_BYTES) }).strict(),
  z.object({ scope, revision, action: z.enum(["erase", "enable", "disable"]) }).strict(),
  z.object({ scope, revision, action: z.literal("share"), channelId, audience: revision, excerpt: z.string().trim().min(1).max(2048) }).strict(),
  z.object({ scope, revision, action: z.literal("revoke"), channelId }).strict(),
]);

export function createMemoryScopes(deps: MemorySource & {
  allowed(auth: RequestAuth, botId: string, threadId: string): boolean;
}) {
  const memory = new ScopedMemory(deps);
  const route: RouteHandler = async ({ req, res, path, method, auth, readBody, json }) => {
    const match = path.match(/^\/api\/work\/bots\/([\w-]{1,128})\/threads\/([\w-]{1,128})\/memory$/);
    if (!match) return PASS;
    const botId = match[1], threadId = match[2];
    const at = { botId, threadId };
    const allowed = () => deps.allowed(auth, botId, threadId);
    const forbidden = () => json(res, 403, { error: "当前设备没有管理此会话记忆的权限。" });
    res.setHeader("cache-control", "private, no-store");
    if (!allowed()) return forbidden();
    try {
      if (method === "GET") return json(res, 200, memory.snapshot(at));
      if (method !== "PATCH") return json(res, 405, { error: "请使用查看或更新操作。" });
      const parsed = change.safeParse(await readBody(req, 2 * MEMORY_FILE_MAX_BYTES + 1024));
      if (!parsed.success) return json(res, 400, { error: "请检查记忆范围、内容与共享设置。" });
      if (!allowed()) return forbidden();
      return json(res, 200, memory.change(at, parsed.data));
    } catch (error) {
      if (error instanceof NotesUnavailable) return json(res, error.status, { error: error.message });
      if (error instanceof MemoryStoreError) {
        return json(res, error.status, { error: error.code === "conflict" ? "记忆已改变，请重新查看。" : "该记忆文件不可用。" });
      }
      return json(res, 500, { error: "暂时无法打开记忆，请稍后重试。" });
    }
  };
  return {
    route,
    direct: memory.direct.bind(memory),
    botEnabled: memory.botEnabled.bind(memory),
    threadEnabled: memory.threadEnabled.bind(memory),
    mayWrite: memory.mayWrite.bind(memory),
    checkAudience: memory.checkAudience.bind(memory),
    channel: memory.channel.bind(memory),
    forget: memory.forget.bind(memory),
    close: memory.close.bind(memory),
  };
}
