import type { IncomingMessage } from "node:http";

import { DeepSeekFileError, recognizeDeepSeekFile } from "../../shared/deepseek/files.ts";
import { FILE_MAX_BYTES } from "../../shared/upload-limits.ts";
import type { RequestAuth } from "../request-auth.ts";
import { deepSeekAccountSignal, deepSeekRevision } from "./deepseek-balance.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const tooLarge = () => new DeepSeekFileError("识别文件不能超过 100 MiB。", 413);
const broken = () => new DeepSeekFileError("未收到完整的识别文件。", 400);

// 复用附件的二进制传输方式。识别只在内存中进行，不登记附件，不读取任意本地路径。
function readUpload(req: IncomingMessage, signal: AbortSignal, expected?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    const fail = (error: Error) => {
      cleanup();
      req.resume();
      reject(error);
    };
    const cancel = () => fail(new DeepSeekFileError("已取消识别。", 499));
    const interrupted = () => fail(broken());
    const add = (chunk: Uint8Array<ArrayBuffer>) => {
      size += chunk.byteLength;
      if (size > FILE_MAX_BYTES) return fail(tooLarge());
      chunks.push(chunk);
    };
    const finish = () => {
      if (!size || (expected !== undefined && expected !== size)) return fail(broken());
      cleanup();
      resolve(new Blob(chunks));
    };
    const cleanup = () => {
      signal.removeEventListener("abort", cancel);
      req.off("data", add).off("end", finish).off("aborted", interrupted).off("error", interrupted);
    };
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    req.on("data", add).once("end", finish).once("aborted", interrupted).once("error", interrupted);
  });
}

export function createDeepSeekOcrRoutes(deps: {
  key(): string | undefined;
  allowed(auth: RequestAuth): boolean;
  fetcher?: typeof fetch;
}): RouteHandler {
  return async ({ req, res, path, method, url, auth, json }) => {
    if (path !== "/api/deepseek/ocr") return PASS;
    res.setHeader("cache-control", "private, no-store");
    const fail = (status: number, error: string) => {
      if (!req.readableEnded && !req.destroyed) req.resume();
      if (!res.destroyed && !res.writableEnded) json(res, status, { error });
    };
    if (method !== "POST") return fail(405, "请提交待识别的文件。");
    if (!deps.allowed(auth)) return fail(403, "只有管理员可以识别文字。");
    const key = deps.key()?.trim();
    const revision = deepSeekRevision(key);
    const account = deepSeekAccountSignal();
    if (!key || !revision || !account) return fail(409, "请先设置 DeepSeek 官方密钥。");
    const changed = () => fail(409, "账户已切换，请重新选择识别文件。");
    if (req.headers["x-omb-deepseek-revision"] !== revision) return changed();
    const format = req.headers["x-omb-ocr-format"];
    if (url.search || req.headers["content-type"] !== "application/octet-stream" || req.headers["content-encoding"] ||
        typeof format !== "string" || !/^(?:pdf|docx?|pptx?|bmp|tiff?|jpe?g|jfif|png|gif|webp)$/.test(format)) {
      return fail(400, "请选择 PDF、Word、PowerPoint 或常用图片。");
    }
    const size = req.headers["content-length"] === undefined ? undefined : Number(req.headers["content-length"]);
    if (size !== undefined && (!Number.isSafeInteger(size) || size < 1)) return fail(400, "请选择非空文件。");
    if (size !== undefined && size > FILE_MAX_BYTES) return fail(413, tooLarge().message);

    const client = new AbortController();
    const close = () => client.abort();
    const deadline = AbortSignal.timeout(120_000);
    res.once("close", close);
    const current = () => {
      if (client.signal.aborted || res.destroyed || res.writableEnded) return false;
      if (!deps.allowed(auth)) {
        fail(403, "文字识别权限已撤销。");
        return false;
      }
      if (account.aborted || deepSeekRevision(deps.key()) !== revision) {
        changed();
        return false;
      }
      return true;
    };
    try {
      const signal = AbortSignal.any([client.signal, account]);
      const file = await readUpload(req, AbortSignal.any([deadline, signal]), size);
      if (!current()) return;
      // 文件名仅用于声明格式，浏览器不会提交原始文件名。
      const result = await recognizeDeepSeekFile({ key, file, name: `scan.${format}`, signal, fetcher: deps.fetcher });
      if (current()) json(res, 200, { ...result, revision });
    } catch (error) {
      if (!current()) return;
      if (!(error instanceof DeepSeekFileError)) return fail(502, "文字识别暂时不可用。");
      if (error.status === 499 && deadline.aborted) return fail(408, "识别文件上传超时。");
      // 官方密钥错误与本机登录失效分开，避免触发客户端退出。
      const status = error.status === 401 || error.status === 403 ? 422 : error.status;
      return fail(status, error.message);
    } finally {
      res.off("close", close);
    }
  };
}
