import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FILE_MAX_BYTES } from "../../shared/upload-limits.ts";
import { deepSeekRevision } from "./deepseek-balance.ts";
import { createDeepSeekOcrRoutes } from "./deepseek-ocr.ts";
import { PASS } from "./pass.ts";

const key = "fixture-credential";
const path = "/api/deepseek/ocr";
const success = () => Response.json({ pages: [{ text: "第一页" }, { text: "第二页", finish_reason: "length" }] });
afterEach(() => { deepSeekRevision(); });

function fixture(fetcher: typeof fetch = async () => success()) {
  const cfg = { key, allowed: true };
  const revision = deepSeekRevision(cfg.key)!;
  const route = createDeepSeekOcrRoutes({ key: () => cfg.key, allowed: () => cfg.allowed, fetcher });
  const start = (options: { method?: string; path?: string; headers?: Record<string, string> } = {}) => {
    const req = Object.assign(new PassThrough(), {
      headers: { "content-type": "application/octet-stream", "x-omb-deepseek-revision": revision, "x-omb-ocr-format": "pdf", ...options.headers },
    });
    const res = Object.assign(new EventEmitter(), { setHeader: vi.fn(), writableEnded: false, destroyed: false });
    const json = vi.fn();
    const url = new URL(options.path ?? path, "http://127.0.0.1");
    const done = route({
      req: req as unknown as IncomingMessage, res: res as unknown as ServerResponse,
      url, auth: { kind: "loopback", scopes: ["admin"] }, method: options.method ?? "POST", path: url.pathname, json, readBody: vi.fn(),
    }).then((out) => ({ out, status: json.mock.calls[0]?.[1], body: json.mock.calls[0]?.[2] }));
    return { req, res, done, json };
  };
  return { cfg, start, revision };
}

describe("官方文字识别路由", () => {
  it("仅允许管理员在当前已配置的账号下主动提交", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const { start, cfg } = fixture(fetcher);
    expect((await start({ path: "/api/files" }).done).out).toBe(PASS);
    expect((await start({ method: "GET" }).done).status).toBe(405);
    expect((await start({ headers: { "x-omb-deepseek-revision": "old" } }).done).status).toBe(409);
    cfg.allowed = false;
    expect((await start().done).status).toBe(403);
    cfg.allowed = true;
    cfg.key = "";
    expect((await start().done).status).toBe(409);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("拒绝路径、无效格式、声明超限、空内容和不完整上传", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const { start } = fixture(fetcher);
    expect((await start({ path: path + "?path=local.pdf" }).done).status).toBe(400);
    const invalidHeaders: Record<string, string>[] = [
      { "x-omb-ocr-format": "../../outside.pdf" }, { "x-omb-ocr-format": "txt" }, { "content-type": "application/json" },
    ];
    for (const headers of invalidHeaders) expect((await start({ headers }).done).status).toBe(400);
    expect((await start({ headers: { "content-length": String(FILE_MAX_BYTES + 1) } }).done).status).toBe(413);
    const empty = start();
    empty.req.end();
    expect((await empty.done).status).toBe(400);
    const partial = start({ headers: { "content-length": "100" } });
    partial.req.end("short");
    expect((await partial.done).status).toBe(400);
    const chunked = start();
    // 用同一片段模拟累计超限，避免为测试保留 100 MiB 的文件副本。
    const chunk = Buffer.alloc(1024 * 1024);
    for (let index = 0; index < 101; index++) chunked.req.emit("data", chunk);
    chunked.req.end();
    expect((await chunked.done).status).toBe(413);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("拼接二进制上传，只返回安全的文字、截断标志和账户版本", async () => {
    const fetcher = vi.fn(async (_url: Parameters<typeof fetch>[0], _init?: RequestInit) => success());
    const { start, revision } = fixture(fetcher);
    const { req, res, done } = start();
    const data = Buffer.from("文档数据");
    req.write(data.subarray(0, 2));
    req.end(data.subarray(2));
    const response = await done;
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ text: "第一页\n\n第二页", truncated: true, revision });
    expect(JSON.stringify(response.body)).not.toContain(key);
    expect(res.setHeader).toHaveBeenCalledWith("cache-control", "private, no-store");
    expect(fetcher).toHaveBeenCalledOnce();
    const [endpoint, init] = fetcher.mock.calls[0]!;
    expect(endpoint).toBe("https://api.deepseek.com/v1/tools/ocr");
    expect(init?.headers).toEqual({ Authorization: "Bearer " + key });
    const uploaded = (init?.body as FormData).get("file") as File;
    expect(uploaded.name).toBe("scan.pdf");
    expect(await uploaded.text()).toBe("文档数据");
    expect(res.listenerCount("close")).toBe(0);
  });

  it("上传中途更换密钥时不转发文件", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const { start, cfg } = fixture(fetcher);
    const request = start();
    request.req.write("first");
    cfg.key = "replacement";
    deepSeekRevision(cfg.key);
    expect((await request.done).status).toBe(409);
    request.req.end("last");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(["切换账户", "撤销权限", "断开连接"])("%s 后忽略迟到的文字", async (action) => {
    let complete!: (value: Response) => void;
    const fetcher = vi.fn((_url: Parameters<typeof fetch>[0], _init?: RequestInit) => new Promise<Response>((resolve) => { complete = resolve; }));
    const { start, cfg } = fixture(fetcher);
    const request = start();
    request.req.end("文档");
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    const signal = fetcher.mock.calls[0]![1]!.signal!;
    if (action === "断开连接") request.res.emit("close");
    if (action === "撤销权限") cfg.allowed = false;
    if (action === "切换账户") {
      deepSeekRevision("replacement");
      deepSeekRevision(cfg.key);
    }
    if (action !== "撤销权限") expect(signal.aborted).toBe(true);
    complete(success());
    const response = await request.done;
    if (action === "断开连接") expect(request.json).not.toHaveBeenCalled();
    else expect(response.status).toBe(action === "撤销权限" ? 403 : 409);
    expect(JSON.stringify(response)).not.toContain("第一页");
  });

  it("上游拒绝官方密钥时，不退出本机登录或透传原始错误", async () => {
    const { start } = fixture(async () => new Response(key, { status: 401 }));
    const { req, done } = start();
    req.end("资料");
    const response = await done;
    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body)).not.toContain(key);
  });
});
