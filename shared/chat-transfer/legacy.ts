import {
  MAX_TRANSFER_BYTES, MAX_TRANSFER_FILES, MAX_TRANSFER_IMAGE_BYTES, MAX_TRANSFER_MESSAGES, MAX_TRANSFER_SESSIONS,
  type TransferArchive, type TransferFile, type TransferMessage, type TransferSession,
} from "./types.ts";
import { check, imageBase64, imageMime, invalidTransfer, validateArchive } from "./validate.ts";

// 已发布 v0.1.4 与交接归档的导出器均为 ZIP32、STORE、可带数据描述符。
// 仅读取内存切片，绝不将条目名作为本机路径。中央目录、局部头和每个条目的内容分别复核。
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});
export function checksum(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  return (~crc) >>> 0;
}

const badZip = "旧版备份已损坏，或不是旧版直接导出的 ZIP。请重新导出。";
function decode(bytes: Uint8Array) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return invalidTransfer(badZip); }
}

function entries(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  const end = bytes.length - 22;
  check(end >= 0 && u32(end) === 0x06054b50 && !u16(end + 20) && !u32(end + 4), badZip);
  const count = u16(end + 10);
  const start = u32(end + 16);
  check(count === u16(end + 8) && count <= MAX_TRANSFER_SESSIONS + MAX_TRANSFER_FILES + 3 &&
    start + u32(end + 12) === end, badZip);
  const result = new Map<string, Uint8Array>();
  let offset = start, expectedLocal = 0;
  for (let i = 0; i < count; i++) {
    check(offset + 46 <= end && u32(offset) === 0x02014b50, badZip);
    const flags = u16(offset + 8);
    const crc = u32(offset + 16);
    const length = u32(offset + 24);
    const nameLength = u16(offset + 28);
    const local = u32(offset + 42);
    check(!(flags & ~0x0808) && !u16(offset + 10) && u32(offset + 20) === length && !u16(offset + 34), badZip);
    check(local === expectedLocal && local + 30 <= start && u32(local) === 0x04034b50 &&
      u16(local + 6) === flags && !u16(local + 8) && u16(local + 26) === nameLength, badZip);
    const next = offset + 46 + nameLength + u16(offset + 30) + u16(offset + 32);
    const from = local + 30 + nameLength + u16(local + 28);
    const to = from + length;
    check(next <= end && to <= start && nameLength && nameLength <= 2048, badZip);
    const name = decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    check(decode(bytes.subarray(local + 30, local + 30 + nameLength)) === name, badZip);
    const path = name.normalize("NFC");
    check(!result.has(path) && !/[\\\p{Cc}]/u.test(path) && !path.split("/").some(piece => !piece || piece === "." || piece === ".."), badZip);
    if (flags & 8) {
      check(to + 16 <= start && u32(to) === 0x08074b50 && u32(to + 4) === crc &&
        u32(to + 8) === length && u32(to + 12) === length, badZip);
      expectedLocal = to + 16;
    } else {
      check(u32(local + 14) === crc && u32(local + 18) === length && u32(local + 22) === length, badZip);
      expectedLocal = to;
    }
    const data = bytes.subarray(from, to);
    // 个别历史归档可能有账户说明文件，跳过其正文。
    if (path !== "user.json") check(checksum(data) === crc, badZip);
    result.set(path, data);
    offset = next;
  }
  check(expectedLocal === start && offset === end && result.keys().next().value === "manifest.json", badZip);
  return result;
}

function json(bytes?: Uint8Array): unknown {
  check(bytes, badZip);
  try { return JSON.parse(decode(bytes)); }
  catch { return invalidTransfer("备份中的 JSON 残缺或无法读取。"); }
}
function row(value: unknown): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value), badZip);
  return value as Record<string, unknown>;
}
function timestamp(value: unknown) {
  check(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value), badZip);
  const time = Date.parse(value);
  check(Number.isSafeInteger(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19), badZip);
  return time;
}

function legacy(bytes: Uint8Array): TransferArchive {
  const zip = entries(bytes);
  check(row(json(zip.get("manifest.json"))).export_format_version === 3, "仅支持旧版导出的第 3 版会话备份。");
  const list = json(zip.get("chat_session_index.json"));
  check(Array.isArray(list) && list.length <= MAX_TRANSFER_SESSIONS, badZip);
  const ids = new Set<string>();
  let totalMessages = 0, totalFiles = 0, totalImages = 0;
  function file(item: unknown, sessionId: string): TransferFile {
    check(++totalFiles <= MAX_TRANSFER_FILES, "备份中的附件记录过多。");
    const data = row(item);
    const { file_name: filename, file_size: size, id, export_path: path, is_image: image } = data;
    check(typeof filename === "string" && typeof size === "number" && typeof image === "boolean" && typeof id === "string", badZip);
    const name = filename.replace(/[/\\]/g, "_").normalize("NFC");
    const meta = { name, size };
    if (path === null) return meta;
    check(image && typeof path === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id), badZip);
    const key = "chat_sessions/" + sessionId + "_files/" + id + "_" + name;
    check(path.normalize("NFC") === key, "图片未位于对应的会话目录。");
    const original = zip.get(key);
    if (!original || original.length > MAX_TRANSFER_IMAGE_BYTES) return meta;
    check(original.length === size, "图片实际大小与会话记录不一致。");
    const mime = imageMime(original);
    if (!mime) return meta;
    totalImages += Math.ceil(original.length / 3) * 4;
    check(totalImages <= MAX_TRANSFER_BYTES, "图片较多，请分批导入。");
    return { ...meta, mime, base64: imageBase64(original) };
  }
  const sessions: TransferSession[] = list.map(index => {
    const { id, message_count: count } = row(index);
    check(typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id) && !ids.has(id), badZip);
    ids.add(id);
    const data = row(json(zip.get("chat_sessions/" + id + ".json")));
    check(data.id === id && Array.isArray(data.messages) && data.messages.length === count, badZip);
    totalMessages += data.messages.length;
    check(totalMessages <= MAX_TRANSFER_MESSAGES, "备份中的消息过多。");
    check(data.title === null || typeof data.title === "string", badZip);
    const title = (data.title || "旧版会话").replace(/[\r\n\t]/g, " ").trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, "") || "旧版会话";
    const positions = new Map<number, number>();
    const messages: TransferMessage[] = data.messages.map((item, position) => {
      const m = row(item);
      check(typeof m.id === "number" && Number.isSafeInteger(m.id) && m.id > 0 && !positions.has(m.id), badZip);
      check(m.role === "USER" || m.role === "ASSISTANT", badZip);
      const parent = m.parent_id === null ? null : typeof m.parent_id === "number" ? positions.get(m.parent_id) : undefined;
      check(parent !== undefined && Array.isArray(m.fragments), "旧版会话分支不完整。");
      positions.set(m.id, position);
      const files: TransferFile[] = [];
      const parts: string[] = [];
      for (const fragment of m.fragments) {
        const { type, content, files: attached } = row(fragment);
        if (m.role === "USER" && type === "FILE") {
          check(Array.isArray(attached), badZip);
          for (const attachment of attached) files.push(file(attachment, id));
        } else if ((m.role === "USER" && type === "REQUEST") || (m.role === "ASSISTANT" && type === "RESPONSE")) {
          check(typeof content === "string", badZip);
          parts.push(content);
        } else if (m.role === "ASSISTANT" && type === "TEMPLATE_RESPONSE" && typeof content === "string") {
          parts.push("［旧版提示］" + content);
        }
        // 不读取思考过程、搜索工具参数、链接签名或账户信息。
      }
      return { role: m.role === "USER" ? "user" : "assistant", text: parts.join(""), at: timestamp(m.inserted_at), parent, files };
    });
    check(typeof data.current_message_id === "number", badZip);
    const active = positions.get(data.current_message_id);
    check(active !== undefined || (!messages.length && data.current_message_id === 0), "无法定位当前会话分支。");
    return { id, title, createdAt: timestamp(data.inserted_at), updatedAt: timestamp(data.updated_at), messages,
      ...(active === undefined ? {} : { active }) };
  });
  for (const key of zip.keys()) {
    if (key === "manifest.json" || key === "user.json" || key === "chat_session_index.json") continue;
    const match = /^chat_sessions\/([A-Za-z0-9_-]+)(?:\.json|_files\/[^/]+)$/.exec(key);
    check(match && ids.has(match[1]), "备份条目与会话索引不一致。");
  }
  return { version: 1, sessions };
}

export function parseTransfer(bytes: Uint8Array): TransferArchive {
  check(bytes.length <= MAX_TRANSFER_BYTES, "单份备份不能超过 64 MiB。");
  return validateArchive(bytes[0] === 0x50 && bytes[1] === 0x4b ? legacy(bytes) : json(bytes));
}
