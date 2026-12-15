import { check, MAX_BYTES, parsePlugin, readJson, record, text, validateId, validateVersion, type Plugin } from "./manifest.ts";
import { isBuiltin } from "./catalog.ts";

export type IndexEntry = Pick<Plugin, "id" | "name" | "description" | "version" | "author"> & {
  bytes: number;
  sha256: string;
  file: string;
};
export type Source = { index: string; sha256: string };
export const MAX_INDEX_BYTES = 512 * 1024;

export function normalizeIndex(raw: string): string {
  text(raw, "目录地址", 1024);
  const invalid = "请填写不含凭据、参数或片段的 HTTPS 索引地址";
  check(!/[?#\\\s]/u.test(raw) && !/%(?:2e|2f|5c|00)/i.test(raw) && /^https:\/\//i.test(raw), invalid);
  let url: URL;
  let decoded: string;
  try {
    url = new URL(raw);
    decoded = decodeURIComponent(url.pathname);
  } catch { throw new Error(invalid); }
  text(decoded, "目录路径", 1024);
  check(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash &&
    url.pathname.endsWith(".json") && url.href.length <= 1024, invalid);
  return url.href;
}

export function normalizeSources(sources: string[]): string[] {
  check(Array.isArray(sources) && sources.length <= 8, "最多添加 8 个目录");
  const result = Array.from(sources, normalizeIndex);
  check(result.length === new Set(result).size && result.every(Boolean), "请勿重复添加同一目录");
  return result;
}

export function checkedSource(raw: unknown): Source {
  record(raw, ["index", "sha256"]);
  const { index, sha256 } = raw;
  check(typeof index === "string" && index === normalizeIndex(index) &&
    typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256), "安装来源无效");
  return { index, sha256 };
}

function validateEntry(entry: unknown): asserts entry is IndexEntry {
  record(entry, ["id", "name", "description", "author", "version", "bytes", "sha256", "file"]);
  validateId(entry.id);
  check(!isBuiltin(entry.id), "目录不可占用内置插件标识");
  validateVersion(entry.version);
  text(entry.name, "名称", 40);
  text(entry.description, "简介", 240);
  text(entry.author, "作者", 60);
  check(typeof entry.bytes === "number" && Number.isSafeInteger(entry.bytes) &&
    entry.bytes > 0 && entry.bytes <= MAX_BYTES, "文件大小无效");
  check(typeof entry.sha256 === "string" && /^[0-9a-f]{64}$/.test(entry.sha256), "SHA-256 格式错误");
  text(entry.file, "清单路径", 240);
  check(entry.file.endsWith(".json") && entry.file.split("/").every(part => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part)),
    "清单路径必须在索引目录下");
}

export function parseIndex(raw: string): IndexEntry[] {
  check(typeof raw === "string" && new TextEncoder().encode(raw).length <= MAX_INDEX_BYTES, "目录索引超过 512 KiB");
  const data = readJson(raw.replace(/^\uFEFF/u, ""), "请检查目录索引的 JSON 格式");
  record(data, ["format", "generatedBy", "plugins"]);
  if (data.generatedBy !== undefined) text(data.generatedBy, "生成工具", 128);
  check(data.format === 1 && Array.isArray(data.plugins) && data.plugins.length <= 500, "仅支持格式 1 的目录，至多 500 个版本");
  const releases = new Set<string>(), files = new Set<string>();
  const authors = new Map<string, string>();
  return data.plugins.map((entry: unknown) => {
    validateEntry(entry);
    const release = entry.id + "@" + entry.version;
    check(!releases.has(release) && !files.has(entry.file), "插件版本或文件名重复");
    check(!authors.has(entry.id) || authors.get(entry.id) === entry.author, "同一插件的版本作者不一致");
    authors.set(entry.id, entry.author);
    releases.add(release);
    files.add(entry.file);
    return entry;
  });
}

async function fetchBytes(url: string, limit: number, request: typeof fetch): Promise<Uint8Array> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await request(url, {
      credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
      redirect: "error", signal: controller.signal,
    });
    check(response.ok && response.body && !response.redirected && (!response.url || response.url === url),
      "下载失败，HTTP " + response.status);
    const header = response.headers.get("content-length");
    const reader = response.body.getReader();
    const bytes = new Uint8Array(limit);
    let offset = 0;
    try {
      if (header && !response.headers.get("content-encoding")) {
        check(Number(header) <= limit, "下载内容超过大小限制");
      }
      while (true) {
        const { done, value } = await reader.read();
        if (done) return bytes.subarray(0, offset);
        check(value.length <= limit - offset, "下载内容超过大小限制");
        bytes.set(value, offset);
        offset += value.length;
      }
    } finally { await reader.cancel().catch(() => {}); }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function utf8(bytes: Uint8Array) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("请使用 UTF-8 编码"); }
}

export async function fetchIndex(url: string, request: typeof fetch = fetch): Promise<IndexEntry[]> {
  return parseIndex(utf8(await fetchBytes(normalizeIndex(url), MAX_INDEX_BYTES, request)));
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  check(globalThis.crypto?.subtle, "当前环境无法验证插件摘要，请使用安全连接");
  const hash = await globalThis.crypto.subtle.digest("SHA-256", Uint8Array.from(bytes));
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, "0")).join("");
}

export async function verifyRelease(entry: IndexEntry, bytes: Uint8Array): Promise<Plugin> {
  validateEntry(entry);
  const expected = { ...entry };
  check(bytes instanceof Uint8Array && bytes.byteLength === expected.bytes, "文件大小与索引不符");
  // 锁定验收和解析的同一份字节，调用方随后修改传入数据也不能替换内容。
  const data = Uint8Array.from(bytes);
  check(await sha256(data) === expected.sha256, "SHA-256 校验失败，拒绝安装");
  const plugin = parsePlugin(utf8(data));
  for (const key of ["id", "name", "author", "description", "version"] as const) {
    check(plugin[key] === expected[key], "插件信息与目录不符");
  }
  return plugin;
}

export async function fetchRelease(index: string, entry: IndexEntry, request: typeof fetch = fetch): Promise<Plugin> {
  validateEntry(entry);
  const expected = { ...entry };
  const url = new URL(expected.file, normalizeIndex(index)).href;
  return verifyRelease(expected, await fetchBytes(url, expected.bytes, request));
}
