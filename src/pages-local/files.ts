import {
  attachmentBasename, IMAGE_MAX_BYTES, isPrivateAttachmentPath, splitTranscriptAttachments,
} from "../lib/composer-attachments";
import { FILE_MAX_BYTES } from "../../shared/upload-limits";
import type { Message } from "../state/store";
import type { PageFile, PagesDatabase } from "./database";
import { json, ModelProblem, object } from "./model/types";

const images = new Map([
  ["image/png", "png"], ["image/jpeg", "jpg"], ["image/gif", "gif"], ["image/webp", "webp"],
]);
const preview = /^(?:image\/(?:png|jpeg|gif|webp)|audio\/(?:wav|mpeg))$/;
const displayName = (name: string) => attachmentBasename(name).replace(/[\p{Cc}]/gu, "").trim().slice(0, 220);
const fileName = (path: string) => {
  const name = attachmentBasename(path);
  return isPrivateAttachmentPath(name) ? name : undefined;
};
const references = (text = "") => {
  const { images, files } = splitTranscriptAttachments(text);
  return [...images, ...files].filter(file => file.private);
};

export function pageFiles(db: PagesDatabase) {
  const urls = new Map<string, string>();
  const uploads = new Map<string, string>();
  let closed = false;
  function release(path: string) {
    const url = urls.get(path);
    if (url) URL.revokeObjectURL(url);
    urls.delete(path);
  }
  function remember(file: PageFile) {
    if (!closed && !urls.has(file.path) && preview.test(file.mime)) {
      const blob = file.blob.type === file.mime ? file.blob : file.blob.slice(0, file.blob.size, file.mime);
      urls.set(file.path, URL.createObjectURL(blob));
    }
  }
  async function attachment(path: string) {
    const name = fileName(path);
    return name ? db.attachment(name) : undefined;
  }
  async function warm(messages: Message[]) {
    const paths = new Set(messages.flatMap(message => references(message.text).map(entry => attachmentBasename(entry.path))));
    await Promise.all([...paths].filter(path => /\.(?:png|jpg|gif|webp|wav|mp3)$/i.test(path) && !urls.has(path))
      .map(async path => { const file = await attachment(path); if (file) remember(file); }));
  }
  async function upload(url: URL, value: unknown, headers: Headers) {
    const image = url.pathname === "/api/attachments";
    const mime = (headers.get("content-type") ?? "application/octet-stream").split(";")[0].trim().toLowerCase();
    if (!(value instanceof Uint8Array) || !value.length) throw new ModelProblem("请选择有效的文件。");
    if (value.length > (image ? IMAGE_MAX_BYTES : FILE_MAX_BYTES)) throw new ModelProblem("附件超过大小上限。", 413);
    if (image && !images.has(mime)) throw new ModelProblem("请选择 PNG、JPEG、GIF 或 WebP 图片。", 415);
    const uploadId = url.searchParams.get("uploadId")?.slice(0, 128);
    const previous = uploadId && uploads.get(uploadId);
    const existing = previous && await db.attachment(previous);
    if (existing) return json({ path: existing.path, name: existing.name, bytes: existing.blob.size, mime: existing.mime });
    const name = displayName(url.searchParams.get("name") ?? "") || "附件";
    const ext = images.get(mime) ?? /\.([a-z0-9]{1,12})$/i.exec(name)?.[1]?.toLowerCase() ?? "bin";
    const path = crypto.randomUUID() + "." + ext;
    const file = { path, name: image ? "图片." + ext : name, mime, blob: new Blob([new Uint8Array(value)], { type: mime }) };
    await db.update((_data, files) => files.put(file));
    if (uploadId) {
      uploads.set(uploadId, path);
      if (uploads.size > 512) uploads.delete(uploads.keys().next().value!);
    }
    remember(file);
    return json({ path, name: file.name, bytes: file.blob.size, mime });
  }
  async function download(path: string) {
    const file = await attachment(path);
    if (!file) throw new ModelProblem("找不到这份附件。", 404);
    return new Response(file.blob, {
      headers: {
        "content-type": file.mime,
        "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(file.name),
        "content-length": String(file.blob.size),
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }
  async function dispatch(url: URL, method: string, body: unknown, headers: Headers) {
    if (method === "POST" && ["/api/attachments", "/api/files"].includes(url.pathname)) return upload(url, body, headers);
    const route = url.pathname.match(/^\/api\/attachments\/([^/]+)$/);
    if (route && method === "GET") return download(route[1]);
    if (route && method === "DELETE") {
      const path = fileName(route[1]);
      if (!path) throw new ModelProblem("附件地址无效。");
      const unused = await db.update((data, files) => {
        if (Object.values(data.threads).some(thread => thread.messages.some(message => message.text?.includes(path)))
            || data.bots.some(bot => bot.avatarUrl?.includes(path)) || data.settings.profile?.avatarUrl?.includes(path)) return false;
        files.delete(path);
        return true;
      });
      if (unused) release(path);
      return json({ ok: true });
    }
    const fromMessage = url.pathname.match(/^\/api\/threads\/([\w-]+)\/messages\/([\w-]+)\/file$/);
    if (fromMessage && method === "POST") {
      const data = await db.read();
      const thread = Object.hasOwn(data.threads, fromMessage[1]) && data.threads[fromMessage[1]];
      const message = thread && thread.messages.find(item => item.id === fromMessage[2]);
      const match = message && references(message.text).find(file => file.path === object(body).path);
      if (!match) throw new ModelProblem("这份附件不属于当前消息。", 404);
      return download(match.path);
    }
  }
  function close() {
    closed = true;
    for (const path of urls.keys()) release(path);
    uploads.clear();
  }
  return { dispatch, attachment, warm, close, localMediaUrl: (path: string) => urls.get(path) };
}
export type PageFiles = ReturnType<typeof pageFiles>;
