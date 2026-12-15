import { DeepSeekJsonError, readDeepSeekJson } from "./json.ts";

// 官方接口与限制见 https://api-docs.deepseek.com/zh-cn/guides/files_api/ 、
// https://api-docs.deepseek.com/zh-cn/guides/document_parsing/ 和 https://api-docs.deepseek.com/zh-cn/guides/ocr/ 。
const FILES = "https://api.deepseek.com/anthropic/v1/files";
const OCR = "https://api.deepseek.com/v1/tools/ocr";
const MIB = 1024 * 1024;
const IMAGE_FORMATS = new Set(["jpg", "jpeg", "jfif", "png", "gif", "webp"]);
const DOCUMENT_FORMATS = new Set(["pdf", "doc", "docx", "ppt", "pptx", "bmp", "tif", "tiff"]);
const USER_FORMATS = new Set([
  "txt", "md", "mdx", "rst", "log", "csv", "tsv", "xls", "xlsx", "epub", "mobi",
  "json", "jsonl", "ndjson", "xml", "yaml", "yml", "toml", "sql", "ini", "conf", "cfg", "tex",
  "html", "htm", "css", "scss", "less", "js", "jsx", "ts", "tsx", "vue", "svelte", "mjs", "cjs",
  "c", "h", "cpp", "cc", "cxx", "hpp", "cs", "go", "java", "kt", "scala", "m", "swift", "rs",
  "py", "ipynb", "rb", "php", "lua", "dart", "r", "sh", "bash", "zsh", "ps1", "diff", "patch",
]);

export type DeepSeekFileBlock = {
  type: "image" | "document";
  source: { type: "file"; file_id: string };
};

export type DeepSeekFileInfo = { name: string; size: number; type?: string };
type Connection = { key: string; signal?: AbortSignal; fetcher?: typeof fetch };
export type DeepSeekFileInput = Connection & { file: Blob; name: string };
export type DeepSeekUpload = { id: string; block: DeepSeekFileBlock };
export type DeepSeekOcrResult = { text: string; truncated: boolean };

export class DeepSeekFileError extends Error {
  readonly status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = status === 499 ? "AbortError" : "DeepSeekFileError";
    this.status = status;
  }
}

function purposeFor({ name, size, type }: DeepSeekFileInfo, ocr = false) {
  if (!name.trim() || name === "." || name === ".." || /[\\/\p{Cc}]/u.test(name) || new TextEncoder().encode(name).length > 512) {
    throw new DeepSeekFileError("请使用不含路径、长度不超过 512 字节的文件名。", 400);
  }
  if (!Number.isSafeInteger(size) || size < 1) throw new DeepSeekFileError("请选择非空文件。", 400);
  const ext = /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  const mime = type?.split(";")[0]?.toLowerCase() ?? "";
  const image = IMAGE_FORMATS.has(ext) || (!ext && /^image\/(jpeg|png|gif|webp)$/.test(mime));
  const layout = DOCUMENT_FORMATS.has(ext);
  if (ocr && !image && !layout) throw new DeepSeekFileError("文字识别支持 PDF、Word、PowerPoint 和常用图片。", 400);
  if (!image && !layout && !USER_FORMATS.has(ext) && !mime.startsWith("text/")) {
    throw new DeepSeekFileError("DeepSeek 暂不支持这种附件格式。", 400);
  }
  const limit = ocr || layout ? 100 : image ? 64 : 32;
  if (size > limit * MIB) throw new DeepSeekFileError(`该类文件不能超过 ${limit} MiB。`, 413);
  if (ocr) return "text_recognition";
  // 仅 Anthropic 兼容端点支持图片省略 purpose。
  return image ? null : layout ? "rich_layout_recognition" : "user_data";
}

/** 在任何上传发生前检查整批附件。解析后文档的文本大小及内嵌图片数由服务端裁定。 */
export function validateDeepSeekFiles(files: readonly DeepSeekFileInfo[]): void {
  let images = 0, imageBytes = 0, documents = 0;
  for (const file of files) {
    if (purposeFor(file) === null) {
      images++;
      imageBytes += file.size;
    } else {
      documents++;
    }
  }
  if (documents > 20) throw new DeepSeekFileError("一次请求最多引用 20 份文档。", 400);
  if (images > 600 || imageBytes > 200 * MIB) {
    throw new DeepSeekFileError("一次请求最多引用 600 张图片，合计不能超过 200 MiB。", 413);
  }
}

function refusal(status: number) {
  if (status === 401 || status === 403) return new DeepSeekFileError("请检查 DeepSeek 官方密钥和账号权限。", status);
  if (status === 402) return new DeepSeekFileError("DeepSeek 账号余额不足。", status);
  if (status === 429) return new DeepSeekFileError("正在处理的文件过多，请稍后重试。", status);
  if (status === 400 || status === 422) return new DeepSeekFileError("无法处理文件，请检查格式、大小和文档密码。", status);
  if (status === 413) return new DeepSeekFileError("文件超过 DeepSeek 大小限制。", status);
  return new DeepSeekFileError(`DeepSeek 文件请求失败（HTTP ${status}）。`, status);
}

const malformed = () => new DeepSeekFileError("DeepSeek 返回的文件数据不完整。");

async function request(
  { key, signal: caller, fetcher = fetch }: Connection,
  url: string,
  body?: FormData,
) {
  const token = key?.trim();
  if (!token || !/^[!-~]+$/.test(token)) throw new DeepSeekFileError("请先设置有效的 DeepSeek 官方密钥。", 401);
  const ocr = url === OCR;
  const timeout = AbortSignal.timeout(!body ? 30_000 : ocr ? 190_000 : 610_000);
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  try {
    signal.throwIfAborted();
    const response = await fetcher(url, {
      method: body ? "POST" : "DELETE",
      headers: ocr
        ? { Authorization: `Bearer ${token}` }
        : { "x-api-key": token, "anthropic-beta": "files-api-2025-04-14" },
      credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
      body, signal,
    });
    if (!response.ok || response.redirected || signal.aborted) {
      await response.body?.cancel().catch(() => {});
      throw response.redirected ? malformed() : refusal(response.status);
    }
    const raw = await readDeepSeekJson(response, ocr ? 32 * MIB : 64 * 1024, signal);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw malformed();
    const result = raw as Record<string, unknown>;
    signal.throwIfAborted();
    const reflected = (value: unknown) => typeof value === "string" && (value === token || (token.length >= 8 && value.includes(token)));
    if (reflected(result.id) || (Array.isArray(result.pages) && result.pages.some((page) => reflected(page?.text)))) throw malformed();
    return result;
  } catch (error) {
    // 错误正文、底层传输异常与调用方的取消原因都可能含有敏感内容。
    if (caller?.aborted) throw new DeepSeekFileError("已取消文件请求。", 499);
    if (timeout.aborted) throw new DeepSeekFileError("DeepSeek 文件请求超时，请先确认处理结果。", 504);
    if (error instanceof DeepSeekFileError) throw error;
    if (error instanceof DeepSeekJsonError) {
      throw error.kind === "too-large" ? new DeepSeekFileError("DeepSeek 文件响应过大。") : malformed();
    }
    throw new DeepSeekFileError("无法连接 DeepSeek 文件服务，请检查网络或通过自托管服务连接。");
  }
}

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{1,256}$/.test(id);
}

/** 调用方只在用户选定官方渠道并确认发送后调用。上传中断也可能已完成解析，故不自动重试。 */
export async function uploadDeepSeekFile(input: DeepSeekFileInput & { expiresAfterSeconds?: number }): Promise<DeepSeekUpload> {
  const { name, file, expiresAfterSeconds } = input;
  const purpose = purposeFor({ name, size: file.size, type: file.type });
  const form = new FormData();
  if (purpose) form.append("purpose", purpose);
  if (expiresAfterSeconds !== undefined) {
    if (!Number.isInteger(expiresAfterSeconds) || expiresAfterSeconds < 3600 || expiresAfterSeconds > 2592000) {
      throw new DeepSeekFileError("附件有效期必须在 1 小时到 30 天之间。", 400);
    }
    form.append("expires_after[anchor]", "created_at");
    form.append("expires_after[seconds]", String(expiresAfterSeconds));
  }
  form.append("file", file, name);
  const { id, type } = await request(input, FILES, form);
  if (!validId(id) || (type !== undefined && type !== "file")) throw malformed();
  return { id, block: { type: purpose ? "document" : "image", source: { type: "file", file_id: id } } };
}

/** 调用方传入最初上传时使用的同一账号，远端删除不修改本机附件。 */
export async function deleteDeepSeekFile(input: Connection & { id: string }): Promise<void> {
  const { id } = input;
  if (!validId(id)) throw new DeepSeekFileError("附件标识无效。", 400);
  const result = await request(input, `${FILES}/${encodeURIComponent(id)}`);
  if (result.id !== id || result.type !== "file_deleted") throw malformed();
}

/** 独立文字识别不创建云端文件，也不把结果直接提交给聊天模型。 */
export async function recognizeDeepSeekFile(input: DeepSeekFileInput): Promise<DeepSeekOcrResult> {
  const { name, file } = input;
  purposeFor({ name, size: file.size, type: file.type }, true);
  const form = new FormData();
  form.append("purpose", "text_recognition");
  form.append("file", file, name);
  const { pages, page_count: count } = await request(input, OCR, form);
  if (!Array.isArray(pages) || !pages.length || pages.length > 1000 || (count !== undefined && count !== pages.length)) {
    throw malformed();
  }
  let truncated = false;
  const text = pages.map((page, index) => {
    if (typeof page?.text !== "string" || (page.index !== undefined && page.index !== index)) throw malformed();
    if (page.finish_reason === "length") truncated = true;
    else if (page.finish_reason !== undefined && page.finish_reason !== "stop") throw malformed();
    return page.text as string;
  }).join("\n\n").trim();
  if (!text) throw new DeepSeekFileError("没有识别出文字，请检查文件内容。");
  return { text, truncated };
}
