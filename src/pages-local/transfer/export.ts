import type { TransferFile, TransferMessage, TransferSession } from "../../../shared/chat-transfer/types";
import { MAX_TRANSFER_BYTES, MAX_TRANSFER_IMAGE_BYTES } from "../../../shared/chat-transfer/types";
import { check, imageBase64, imageMime, validateArchive } from "../../../shared/chat-transfer/validate";
import { attachmentBasename, splitTranscriptAttachments } from "../../lib/composer-attachments";
import type { PagesDatabase } from "../database";

// 只在使用者点击导出后调用。仅遍历会话中的文字和它们明确引用的本地图片。
export async function exportPageHistory(db: PagesDatabase, secret?: (text: string) => boolean) {
  const data = await db.read();
  const sessions: TransferSession[] = [];
  let bytes = 0;
  for (const bot of data.bots) {
    for (const task of bot.tasks ?? []) {
      const thread = data.threads[task.threadId];
      if (!thread) continue;
      const messages: TransferMessage[] = [];
      const positions = new Map<string, number>();
      for (const message of thread.messages) {
        if (message.kind !== "text" || message.queued) continue;
        const user = message.role === "user";
        const raw = message.text ?? "";
        const files: TransferFile[] = [];
        const split = user ? splitTranscriptAttachments(raw) : undefined;
        if (split) for (const part of [...split.images, ...split.files]) {
          const file = part.private ? await db.attachment(attachmentBasename(part.path)) : undefined;
          const meta: TransferFile = { name: part.name, size: file?.blob.size ?? 0 };
          if (file && file.mime.startsWith("image/") && file.blob.size <= MAX_TRANSFER_IMAGE_BYTES) {
            bytes += Math.ceil(file.blob.size / 3) * 4;
            check(bytes <= MAX_TRANSFER_BYTES, "浏览器中的图片总计超过备份上限。");
            const original = new Uint8Array(await file.blob.arrayBuffer());
            if (imageMime(original) === file.mime) {
              meta.mime = file.mime;
              meta.base64 = imageBase64(original);
            }
          }
          files.push(meta);
        }
        const parent = message.parentId === null ? null : (message.parentId ? positions.get(message.parentId) : undefined);
        positions.set(message.id, messages.length);
        messages.push({ role: user ? "user" : "assistant", text: split?.display ?? raw, at: message.at, files, parent });
      }
      if (!messages.length) continue;
      const active = thread.activeLeafId ? positions.get(thread.activeLeafId) : undefined;
      sessions.push({
        id: task.threadId, title: (task.title || bot.name).trim().slice(0, 80),
        createdAt: task.createdAt, updatedAt: task.updatedAt ?? messages.at(-1)!.at, messages, active,
      });
    }
  }
  check(sessions.length, "还没有可以备份的聊天消息。");
  return validateArchive({ version: 1, sessions }, secret);
}
