import {
  MAX_TRANSFER_BYTES, MAX_TRANSFER_FILES, MAX_TRANSFER_IMAGE_BYTES, MAX_TRANSFER_MESSAGES, MAX_TRANSFER_SESSIONS,
  type TransferFile, type TransferMessage, type TransferSession,
} from "../../../shared/chat-transfer/types";
import { check, imageBase64, imageMime, invalidTransfer, validateArchive } from "../../../shared/chat-transfer/validate";

type Row = Record<string, unknown>;
const absent = "这个浏览器中没有找到旧版聊天。请使用原来的浏览器和网站，或选择旧版 ZIP。";
const broken = "旧版浏览器中的会话记录不完整，请改用旧版导出的 ZIP。";

function record(value: unknown): Row {
  check(value && typeof value === "object" && !Array.isArray(value), broken);
  return value as Row;
}

// 只打开既有的同源旧版聊天库，不枚举站点上的其他数据库。旧库不存在时中止首次建库事务。
function oldDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("chat-demo");
    request.onupgradeneeded = () => request.transaction?.abort();
    request.onerror = request.onblocked = () => reject(Object.assign(new Error(absent), { status: 404 }));
    request.onsuccess = () => resolve(request.result);
  });
}

function load(db: IDBDatabase): Promise<{ sessions: Row[]; images: Map<string, Blob> }> {
  check(db.version === 11 && db.objectStoreNames.contains("sessions") && db.objectStoreNames.contains("files"), broken);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["sessions", "files"], "readonly");
    const sessions: Row[] = [];
    const images = new Map<string, Blob>();
    const seen = new Set<string>();
    let count = 0;
    let reason: unknown;
    const cursor = tx.objectStore("sessions").openCursor();
    cursor.onsuccess = () => {
      const current = cursor.result;
      if (!current) return;
      try {
        const item = record(current.value);
        check(Array.isArray(item.messages), broken);
        count += item.messages.length;
        check(sessions.length < MAX_TRANSFER_SESSIONS && count <= MAX_TRANSFER_MESSAGES,
          "旧版会话数量超过一次导入的上限，请使用分批备份。");
        sessions.push(item);
        for (const raw of item.messages) {
          const message = record(raw);
          if (message.role !== "user" || !Array.isArray(message.files)) continue;
          for (const entry of message.files) {
            const file = record(entry);
            const id = file.id;
            if (typeof id !== "string" || file.isImage !== true || seen.has(id)) continue;
            check(seen.size < MAX_TRANSFER_FILES, "旧版附件数量过多。");
            seen.add(id);
            const request = tx.objectStore("files").get(id);
            request.onsuccess = () => {
              const blob = request.result?.blob;
              if (blob instanceof Blob && blob.size <= MAX_TRANSFER_IMAGE_BYTES) images.set(id, blob);
            };
          }
        }
        current.continue();
      } catch (error) {
        reason = error;
        tx.abort();
      }
    };
    tx.oncomplete = () => resolve({ sessions, images });
    tx.onabort = () => reject(reason ?? Object.assign(new Error(broken), { status: 400 }));
  });
}

export async function recoverLegacySessions(rows: Row[], images: Map<string, Blob>, secret?: (text: string) => boolean) {
  check(rows.length > 0, absent);
  const sessions: TransferSession[] = [];
  let bytes = 0;
  for (const item of rows) {
    check(typeof item.id === "string" && typeof item.title === "string" && Array.isArray(item.messages) &&
      typeof item.createdAt === "number" && typeof item.updatedAt === "number", broken);
    const positions = new Map<string, number>();
    const messages: TransferMessage[] = [];
    const linear = item.rootMessageId === undefined;
    for (const source of item.messages) {
      const message = record(source);
      const { id, role, createdAt } = message;
      check(typeof id === "string" && !positions.has(id) && typeof createdAt === "number", broken);
      check(role === "user" || role === "assistant", broken);
      const parent = linear ? (messages.length ? messages.length - 1 : null)
        : message.parentId === null ? null : typeof message.parentId === "string" ? positions.get(message.parentId) : undefined;
      check(parent !== undefined, broken);
      positions.set(id, messages.length);
      const files: TransferFile[] = [];
      let text = "";
      if (role === "user") {
        check(typeof message.content === "string" && Array.isArray(message.files), broken);
        text = message.content;
        for (const sourceFile of message.files) {
          const entry = record(sourceFile);
          check(typeof entry.id === "string" && typeof entry.name === "string" && typeof entry.size === "number", broken);
          const file: TransferFile = { name: entry.name.replace(/[/\\]/g, "_").normalize("NFC"), size: entry.size };
          const blob = entry.isImage === true && images.get(entry.id);
          if (blob && blob.size <= MAX_TRANSFER_IMAGE_BYTES) {
            bytes += Math.ceil(blob.size / 3) * 4;
            check(bytes <= MAX_TRANSFER_BYTES, "旧版图片超过 64 MiB，请使用分批备份。");
            const original = new Uint8Array(await blob.arrayBuffer());
            const mime = imageMime(original);
            if (mime) {
              file.base64 = imageBase64(original);
              file.mime = mime;
            }
          }
          files.push(file);
        }
      } else {
        check(Array.isArray(message.blocks), broken);
        const blocks = message.blocks.map(record);
        const searched = blocks.some(block => block.type === "server_tool_use");
        for (const block of blocks) {
          if (block.type !== "text" || typeof block.text !== "string") continue;
          if (block.isTemplate === true) text += "［旧版提示］";
          text += searched ? block.text.replace(/\[citation:\d+\]/g, "") : block.text;
        }
      }
      messages.push({ role, text, files, at: createdAt, parent });
    }
    let active: number | undefined;
    if (!linear && messages.length) {
      let next = item.rootMessageId;
      let previous: number | null = null;
      while (next !== undefined && next !== null) {
        check(typeof next === "string", broken);
        const index = positions.get(next);
        check(index !== undefined && messages[index].parent === previous, broken);
        previous = active = index;
        next = record(item.messages[index]).selectedChildId;
      }
      check(active !== undefined, broken);
    }
    const title = item.title.replace(/[\r\n\t]/g, " ").trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, "") || "旧版会话";
    sessions.push({ id: item.id, title, createdAt: item.createdAt, updatedAt: item.updatedAt, messages, active });
  }
  return validateArchive({ version: 1, sessions }, secret);
}

export async function recoverLegacyPage(secret?: (text: string) => boolean) {
  const db = await oldDatabase().catch(() => invalidTransfer(absent));
  try {
    const { sessions, images } = await load(db);
    return await recoverLegacySessions(sessions, images, secret);
  } finally { db.close(); }
}
