import { redactSecretsInText } from "../redact.ts";
import {
  MAX_TRANSFER_BYTES, MAX_TRANSFER_FILES, MAX_TRANSFER_IMAGE_BYTES,
  MAX_TRANSFER_MESSAGES, MAX_TRANSFER_SESSIONS,
  type TransferArchive, type TransferFile, type TransferMessage, type TransferSession, type TransferSummary,
} from "./types.ts";

export function invalidTransfer(message = "备份中的会话或附件格式不正确。"): never {
  throw Object.assign(new Error(message), { status: 400 });
}

export function check(value: unknown, reason?: string): asserts value {
  if (!value) invalidTransfer(reason);
}

function fields(raw: unknown, allow: string[]): Record<string, unknown> {
  check(raw && typeof raw === "object" && !Array.isArray(raw));
  check(Object.keys(raw).every(key => allow.includes(key)));
  return raw as Record<string, unknown>;
}

const controls = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u;
const secrets = /\b(?:bearer\s+\S{8,}|sk-[\w-]{12,}|(?:api[_-]?key|password|access[_-]?token)\s*["']?\s*[=:]\s*["']?\S{6,})/iu;
const internal = /<\s*\/?\s*(?:attached-(?:file|image)|pasted-text|citation)\b|\/api\/(?:attachments|files)(?:\/|[?#])/iu;

function integer(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max);
  return value;
}

export function imageMime(bytes: Uint8Array): string | undefined {
  const starts = (...values: number[]) => values.every((v, i) => v === bytes[i]);
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  if (starts(0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  return undefined;
}

export function imageBytes(base64: string): Uint8Array<ArrayBuffer> {
  check(base64.length > 0 && base64.length <= Math.ceil(MAX_TRANSFER_IMAGE_BYTES / 3) * 4);
  try {
    const raw = atob(base64);
    check(btoa(raw) === base64 && raw.length <= MAX_TRANSFER_IMAGE_BYTES);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
  } catch { return invalidTransfer("图片内容不完整，请重新导出。"); }
}

export function imageBase64(data: Uint8Array): string {
  let raw = "";
  for (let offset = 0; offset < data.length; offset += 0x4000) {
    raw += String.fromCharCode(...data.subarray(offset, offset + 0x4000));
  }
  return btoa(raw);
}

// 网页解析后只发送这些字段。服务端和浏览器写入前仍须独立复核。
export function validateArchive(raw: unknown, secret?: (value: string) => boolean): TransferArchive {
  const source = fields(raw, ["version", "sessions"]);
  check(source.version === 1 && Array.isArray(source.sessions));
  check(source.sessions.length > 0, "备份里没有可导入的会话。");
  check(source.sessions.length <= MAX_TRANSFER_SESSIONS, "一次最多导入 500 个会话。");
  const ids = new Set<string>();
  let messageCount = 0, fileCount = 0, total = 0;
  const budget = (n: number) => {
    total += n;
    check(total <= MAX_TRANSFER_BYTES, "会话和图片总计超过 64 MiB，请分批导入。");
  };
  function text(value: unknown, max: number, multi = false): string {
    check(typeof value === "string" && value.length <= max);
    check(multi ? !value.includes("\0") : !controls.test(value));
    budget(value.length);
    check(!internal.test(value), "历史内容包含原生附件或引用标签，请先移除后再导入。");
    check(!secrets.test(value) && redactSecretsInText(value) === value && !secret?.(value),
      "检测到可能的密钥或登录凭据。请先清理原会话，再重新导出。");
    return value;
  }
  function file(value: unknown): TransferFile {
    const entry = fields(value, ["name", "size", "base64", "mime"]);
    const name = text(entry.name, 255);
    check(name.trim() && !/[\\/]/.test(name) && name !== "." && name !== "..", "附件名不安全。");
    const size = integer(entry.size);
    if (entry.base64 === undefined && entry.mime === undefined) return { name, size };
    const { base64, mime } = entry;
    check(typeof base64 === "string" && typeof mime === "string" && size <= MAX_TRANSFER_IMAGE_BYTES);
    budget(base64.length);
    const bytes = imageBytes(base64);
    check(bytes.length === size && imageMime(bytes) === mime, "图片类型或大小与备份不一致。");
    return { name, size, mime, base64 };
  }
  const sessions: TransferSession[] = source.sessions.map(value => {
    const row = fields(value, ["id", "title", "createdAt", "updatedAt", "messages", "active"]);
    const id = text(row.id, 128);
    check(/^[A-Za-z0-9_-]+$/.test(id) && !ids.has(id), "会话编号无效或重复。");
    ids.add(id);
    const title = text(row.title, 80);
    check(title.trim());
    const createdAt = integer(row.createdAt, 8_640_000_000_000_000);
    const updatedAt = integer(row.updatedAt, 8_640_000_000_000_000);
    check(Array.isArray(row.messages));
    messageCount += row.messages.length;
    check(messageCount <= MAX_TRANSFER_MESSAGES, "一次最多导入 5 万条消息。");
    const messages: TransferMessage[] = row.messages.map((value, position) => {
      const message = fields(value, ["role", "text", "at", "files", "parent"]);
      const { role } = message;
      check(role === "user" || role === "assistant");
      const at = integer(message.at, 8_640_000_000_000_000);
      const parent = message.parent === undefined ? (position > 0 ? position - 1 : null)
        : message.parent === null ? null : integer(message.parent, position - 1);
      check(Array.isArray(message.files) && (role === "user" || !message.files.length));
      fileCount += message.files.length;
      check(fileCount <= MAX_TRANSFER_FILES, "一次最多导入 5000 个附件记录。");
      const files = message.files.map(file);
      return { role, text: text(message.text, 2 * 1024 * 1024, true), at, parent, files };
    });
    const active = row.active === undefined ? messages.length - 1 : integer(row.active, messages.length - 1);
    return { id, title, createdAt, updatedAt, messages, ...(active >= 0 ? { active } : {}) };
  });
  const archive: TransferArchive = { version: 1, sessions };
  budget(new TextEncoder().encode(JSON.stringify({ action: "preview", archive })).byteLength - total);
  return archive;
}

export function summarize(sessions: TransferSession[], duplicates = 0): TransferSummary {
  let messages = 0, files = 0, missing = 0;
  for (const session of sessions) {
    messages += session.messages.length;
    for (const message of session.messages) {
      for (const file of message.files) {
        if (file.base64) files++;
        else missing++;
      }
    }
  }
  return { sessions: sessions.length, duplicates, messages, files, missing };
}

export async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function sessionDigest(session: TransferSession): Promise<string> {
  // 会话改名或选中其他分支不应重复导入同一段内容。新增消息仍可单独导入。
  return digest([session.createdAt, session.messages]);
}

function attribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function serializeTransferMessage(message: TransferMessage, imagePath: (file: TransferFile) => string): string {
  const chunks = [message.text];
  for (const file of message.files) {
    if (file.base64) {
      chunks.push('<attached-image path="' + attribute(imagePath(file)) + '" name="' + attribute(file.name) + '" />');
    } else {
      chunks.push("［仅有记录，缺少原件］" + file.name + "（" + file.size + " 字节）");
    }
  }
  return chunks.filter(Boolean).join("\n\n");
}
