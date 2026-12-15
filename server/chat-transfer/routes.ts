import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MAX_TRANSFER_BYTES, type TransferArchive } from "../../shared/chat-transfer/types.ts";
import { validateArchive } from "../../shared/chat-transfer/validate.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/pass.ts";
import { changed, fingerprint, latest, readBackup, TransferError } from "./backup.ts";
import { importChats, planTransfer, unchanged, undoChats, type Host, type Plan } from "./host.ts";

interface Dependencies extends Host {
  allowed(auth: RequestAuth): boolean;
  secret(text: string): boolean;
}

const request = z.discriminatedUnion("action", [
  z.object({ action: z.literal("preview"), archive: z.unknown() }).strict(),
  z.object({ action: z.literal("confirm"), token: z.string().uuid() }).strict(),
  z.object({ action: z.literal("backup"), backupId: z.string().uuid() }).strict(),
  z.object({ action: z.literal("undo"), backupId: z.string().uuid(), approved: z.literal(true) }).strict(),
]);
const ttl = 5 * 60_000;
type Preview = { expires: number; token: string; plan: Plan; size: number; timer: NodeJS.Timeout };
const bad = () => new TransferError(400, "会话或图片未通过验证，请检查格式、文件大小和敏感信息。");
const denied = () => new TransferError(403, "只有此设备上已授权的管理员可迁移会话。");

function device(auth: RequestAuth) {
  if (!auth.scopes.includes("admin")) throw denied();
  if (auth.kind === "session") {
    const { session } = auth;
    if (auth.via === "ticket" || session.token || "pages" in session && session.pages ||
      !session.scopes.includes("admin")) throw denied();
    return fingerprint("session/" + session.id);
  }
  if (auth.trust === "service" || auth.companionDevice || !(auth.desktopViewer || auth.desktopMain)) throw denied();
  return fingerprint("desktop/owner");
}

export function createChatTransferRoutes(deps: Dependencies): RouteHandler {
  const previews = new Map<string, Preview>();
  const removing = new Set<string>();
  const forget = (owner: string) => {
    const preview = previews.get(owner);
    if (preview) clearTimeout(preview.timer);
    previews.delete(owner);
  };
  function checkSecrets(archive: TransferArchive) {
    if (deps.secret(JSON.stringify(archive))) throw bad();
  }
  function validated(input: unknown): TransferArchive {
    try {
      const archive = validateArchive(input);
      checkSecrets(archive);
      return archive;
    } catch { throw bad(); }
  }

  return async ({ path, method, req, res, auth, readBody, json }) => {
    if (path !== "/api/chat-transfer") return PASS;
    res.setHeader("cache-control", "no-store, private");
    try {
      const owner = device(auth);
      const active = () => {
        if (!deps.allowed(auth) || device(auth) !== owner) {
          forget(owner);
          throw denied();
        }
      };
      active();
      if (method === "GET") {
        const row = latest(owner);
        return json(res, 200, row ? { backupId: row.backupId, canUndo: unchanged(deps, row) } : {});
      }
      if (method !== "POST") return json(res, 405, { error: "仅支持读取或确认迁移操作。" });
      const body: unknown = await readBody(req, MAX_TRANSFER_BYTES).catch((error: unknown) => {
        if ((error as { status?: number })?.status === 413) throw new TransferError(413, "备份超过 64 MiB，请分批迁移。");
        throw bad();
      });
      active();
      const parsed = request.safeParse(body);
      if (!parsed.success) throw bad();
      const input = parsed.data;
      if (removing.has(owner)) throw changed();
      if (input.action === "preview") {
        const archive = validated(input.archive);
        const plan = await planTransfer(deps.store, archive.sessions);
        active();
        if (removing.has(owner)) throw changed();
        const size = Buffer.byteLength(JSON.stringify(archive));
        forget(owner);
        const bytes = [...previews.values()].reduce((total, item) => total + item.size, size);
        if (bytes > MAX_TRANSFER_BYTES * 2 || previews.size >= 8) {
          throw new TransferError(429, "其他设备正在预览较大的备份，请稍后重试。");
        }
        const token = randomUUID();
        const timer = setTimeout(() => forget(owner), ttl);
        timer.unref();
        previews.set(owner, { expires: Date.now() + ttl, token, plan, size, timer });
        return json(res, 200, { token, summary: plan.summary });
      }
      if (input.action === "confirm") {
        const preview = previews.get(owner);
        if (!preview || preview.token !== input.token) throw changed();
        forget(owner);
        if (preview.expires <= Date.now()) throw changed();
        checkSecrets({ version: 1, sessions: preview.plan.items.map(item => item.session) });
        return json(res, 200, importChats(deps, owner, preview.plan));
      }
      const row = latest(owner);
      if (!row || row.backupId !== input.backupId) throw changed();
      const archive = validated(readBackup(row));
      if (input.action === "backup") return json(res, 200, archive);
      removing.add(owner);
      forget(owner);
      try {
        const result = await undoChats(deps, row, () => {
          active();
          if (latest(owner)?.backupId !== row.backupId) throw changed();
        });
        return json(res, 200, result);
      } finally {
        removing.delete(owner);
      }
    } catch (error) {
      if (error instanceof TransferError) return json(res, error.status, { error: error.message });
      if ((error as { status?: number })?.status === 507) {
        return json(res, 507, { error: "附件存储空间不足，请释放空间后重试。" });
      }
      return json(res, 500, { error: "迁移操作未完成，请检查宿主存储和迁移记录。" });
    }
  };
}
