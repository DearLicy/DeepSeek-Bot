import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { Parser } from "tar";
import { z } from "zod";
import type { DshBundlePreview } from "../../../shared/dsh-bundles.ts";

export const npmName = z.string().max(214).regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/);
export const npmVersion = z.string().max(100).regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
export const sha = z.string().regex(/^[0-9a-f]{64}$/);
export const release = z.object({ name: npmName, version: npmVersion, sha256: sha }).strict();
export type Release = z.infer<typeof release>;
export type Preview = { info: DshBundlePreview; data: Buffer; manifest: { name: string; version: string; engines?: { dsh?: string }; peerDependencies?: Record<string, string>; platforms?: string[] } };
export const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const registry = "https://registry.npmjs.org";
const maxArchive = 16 * 1024 * 1024;
const decode = (bytes: Buffer) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
const tarball = z.object({ name: npmName, version: npmVersion, dist: z.object({
  tarball: z.string().max(1024), integrity: z.string().regex(/^sha512-[a-zA-Z0-9+/]{86}==$/),
}) });
const manifest = z.object({
  name: npmName, version: npmVersion, description: z.string().max(3000).optional(),
  engines: z.object({ dsh: z.string().max(128).optional() }).optional(),
  peerDependencies: z.record(z.string(), z.string().max(256)).optional(),
  dsh: z.object({
    bundle: z.object({
      patch: z.union([z.string(), z.array(z.string()).min(1).max(40)]),
      platforms: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,30}$/)).min(1).max(32).optional(),
    }),
    client: z.object({
      platform: z.string().regex(/^[a-z][a-z0-9_-]{0,30}$/), immediately: z.boolean().optional(),
      inject: z.array(npmName).max(128).optional(),
    }).optional(),
  }),
  scripts: z.record(z.string(), z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
});
export class BundleError extends Error {
  readonly status: number;
  constructor(message: string, status = 409) { super(message); this.status = status; }
}
const invalid = () => new BundleError("插件包来源、摘要、名称或补丁与发布信息不一致。", 422);

async function read(fetcher: typeof fetch, url: string, limit: number) {
  const response = await fetcher(url, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(30000) });
  if (!response.ok || !response.body || response.redirected || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new BundleError("未能从 npm 获取指定版本，或插件包过大。", 422);
  }
  const reader = response.body.getReader();
  const pieces: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > limit) throw invalid();
      pieces.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(pieces);
}

// 只在内存中读元数据和清单，安装前绝不解包到磁盘或调用插件代码。
async function metadata(data: Buffer) {
  const bytes = gunzipSync(data, { maxOutputLength: 64 * 1024 * 1024 });
  if (bytes.length < 1024 || bytes.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))) throw invalid();
  const files = new Set<string>();
  const pieces: Buffer[] = [];
  let bad = false;
  await new Promise<void>((resolve, reject) => {
    const parser = new Parser({ strict: true, brotli: false, zstd: false, onReadEntry(entry) {
      const path = entry.path.replace(/\/$/, "");
      if (!/^package(?:\/|$)/.test(path) || /[\p{Cc}\\:]/u.test(path) ||
          path.split("/").some(part => !part || part === "." || part === "..") ||
          files.size >= 8192 || (entry.type !== "File" && entry.type !== "Directory")) bad = true;
      if (entry.type === "File") {
        if (files.has(path)) bad = true;
        files.add(path);
      }
      if (entry.path === "package/package.json" && entry.size <= 256 * 1024) {
        entry.on("data", (piece: Buffer) => pieces.push(Buffer.from(piece)));
      } else entry.resume();
    } });
    parser.on("error", reject);
    parser.on("end", resolve);
    parser.end(bytes);
  });
  if (bad || !pieces.length) throw invalid();
  const pkg = manifest.parse(decode(Buffer.concat(pieces)));
  const names = pkg.dsh.bundle.patch;
  const patch = (typeof names === "string" ? [names] : names).map(path => path.replace(/^\.\//, ""));
  if (patch.some(path => !files.has("package/" + path) || path.length > 256)) throw invalid();
  return { pkg, patch };
}

export async function inspectRelease(spec: string, fetcher: typeof fetch = fetch): Promise<Preview> {
  const at = spec.lastIndexOf("@");
  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);
  if (at < 1 || !npmName.safeParse(name).success || !npmVersion.safeParse(version).success) {
    throw new BundleError("请填写 npm 包名和固定版本，例如 dsb-text-tools@1.0.0。", 400);
  }
  try {
    const description = await read(fetcher, registry + "/" + name.replace("/", "%2f") + "/" + version, 1024 * 1024);
    const info = tarball.parse(decode(description));
    const expected = registry + "/" + name + "/-/" + name.split("/").at(-1) + "-" + version + ".tgz";
    if (info.name !== name || info.version !== version || info.dist.tarball !== expected) throw invalid();
    const data = await read(fetcher, expected, maxArchive);
    if ("sha512-" + createHash("sha512").update(data).digest("base64") !== info.dist.integrity) throw invalid();
    const { pkg, patch } = await metadata(data);
    if (pkg.name !== name || pkg.version !== version) throw invalid();
    const permissions = [
      "DSH 原生扩展可在工作设备上执行代码，访问工作区、进程和网络，仅安装可信发布者的版本。",
      "可能加载 Cordis 服务、工具及原生客户端模块，权限不受跨端声明式插件限制。",
    ];
    if (pkg.dsh.bundle.platforms) permissions.push("适用的工作设备系统为 " + pkg.dsh.bundle.platforms.join("、") + "。");
    if (pkg.dsh.client) {
      const { platform, immediately, inject } = pkg.dsh.client;
      permissions.push("包含 " + platform + " 客户端模块，" + (immediately ? "在首批客户端组件中加载。" : "由原生客户端加载。"));
      if (inject?.length) permissions.push("客户端声明依赖 " + inject.join("、") + "。");
    }
    const dependencies = Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies });
    if (dependencies.length) {
      permissions.push("声明了 " + dependencies.length + " 项依赖，摘要仅校验当前安装包。");
      const names = dependencies.filter(item => npmName.safeParse(item).success).slice(0, 12);
      if (names.length) permissions.push("依赖包括 " + names.join("、") + "。");
    }
    if (pkg.scripts) permissions.push("安装时不允许自动运行依赖的构建脚本。");
    const peers = Object.entries(pkg.peerDependencies ?? {}).filter(([id]) => /^@deepseek-ai\/dsh(?:-|$)/.test(id));
    const requirements = pkg.engines?.dsh ?? peers.map(([id, range]) => id + " " + range).join("，");
    return {
      data, manifest: { name, version, engines: pkg.engines, peerDependencies: pkg.peerDependencies, platforms: pkg.dsh.bundle.platforms },
      info: { name, version, description: pkg.description?.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 420),
        sha256: digest(data), bytes: data.length, source: expected, requirements: requirements || undefined,
        permissions, patch, confirmation: randomUUID() },
    };
  } catch (e) {
    if (e instanceof BundleError) throw e;
    throw new BundleError("无法验证该插件版本的清单和补丁，请核实发布信息。", 422);
  }
}
