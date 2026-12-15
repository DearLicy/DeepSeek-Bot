import { describe, expect, it, vi } from "vitest";
import {
  DeepSeekFileError, deleteDeepSeekFile, recognizeDeepSeekFile, uploadDeepSeekFile, validateDeepSeekFiles,
} from "./files.ts";

const key = "fixture-account";
const file = new Blob(["资料"]);
const id = "file-api-fixture";
const url = "https://api.deepseek.com/anthropic/v1/files";
const MiB = 1024 * 1024;

function capture(returnValue: () => Response) {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetcher: typeof fetch = async (resource, options) => {
    requests.push({ url: String(resource), init: options ?? {} });
    return returnValue();
  };
  return { requests, fetcher };
}

describe("DeepSeek 官方附件协议", () => {
  it.each([
    ["示例.PnG", null, "image"],
    ["截图.jpeg", null, "image"],
    ["合同.pdf", "rich_layout_recognition", "document"],
    ["简历.DOCX", "rich_layout_recognition", "document"],
    ["演示.ppt", "rich_layout_recognition", "document"],
    ["源码.ts", "user_data", "document"],
    ["说明.md", "user_data", "document"],
    ["报表.xlsx", "user_data", "document"],
    ["书籍.epub", "user_data", "document"],
  ] as const)("上传 %s 时按协议声明用途并返回对应的消息块", async (name, purpose, type) => {
    const { fetcher, requests } = capture(() => Response.json({ id, type: "file", filename: name }));
    const uploaded = await uploadDeepSeekFile({ key, file, name, fetcher });
    expect(uploaded).toEqual({ id, block: { type, source: { type: "file", file_id: id } } });
    expect(requests).toHaveLength(1);
    const [call] = requests;
    expect(call.url).toBe(url);
    expect(call.init).toMatchObject({ method: "POST", credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer" });
    expect(call.init.headers).toEqual({ "x-api-key": key, "anthropic-beta": "files-api-2025-04-14" });
    const body = call.init.body as FormData;
    expect([...body.keys()]).toEqual(purpose ? ["purpose", "file"] : ["file"]);
    expect(body.get("purpose")).toBe(purpose);
    expect(body.get("file")).toMatchObject({ name, size: file.size });
  });

  it("只将源文件名写入表单，允许设置临时有效期", async () => {
    const { fetcher, requests } = capture(() => Response.json({ id }));
    const input = { key, name: "会话.pdf", file: new File(["正文"], "本地原件.pdf"), fetcher };
    for (const expiresAfterSeconds of [3599, 2592001, 3600.1]) {
      await expect(uploadDeepSeekFile({ ...input, expiresAfterSeconds })).rejects.toMatchObject({ status: 400 });
    }
    expect(requests).toHaveLength(0);
    await uploadDeepSeekFile({ ...input, expiresAfterSeconds: 3600 });
    const body = requests[0].init.body as FormData;
    expect([...body.keys()]).toEqual(["purpose", "expires_after[anchor]", "expires_after[seconds]", "file"]);
    expect(body.get("expires_after[anchor]")).toBe("created_at");
    expect(body.get("expires_after[seconds]")).toBe("3600");
    expect(body.get("file")).toMatchObject({ name: input.name });
  });

  it("对当前账号执行指定文件删除，验证删除回执", async () => {
    const { fetcher, requests } = capture(() => Response.json({ id, type: "file_deleted" }));
    await deleteDeepSeekFile({ key, id, fetcher });
    expect(requests[0].url).toBe(url + "/" + id);
    expect(requests[0].init).toMatchObject({ method: "DELETE", redirect: "error", credentials: "omit" });
    expect(requests[0].init.body).toBeUndefined();
    expect(requests[0].init.headers).toEqual({ "x-api-key": key, "anthropic-beta": "files-api-2025-04-14" });
    await expect(deleteDeepSeekFile({ key, id: "file-api-other", fetcher })).rejects.toMatchObject({ status: 502 });
    await expect(deleteDeepSeekFile({ key, id, fetcher: async () => Response.json({ id, type: "file" }) })).rejects.toThrow(DeepSeekFileError);
  });

  it("拒绝异常文件名、越界标识、空密钥及路径，绝不发送请求", async () => {
    const fetcher = vi.fn<typeof fetch>();
    for (const name of ["", ".", "../上级.pdf", "目录\\文件.png", "中文".repeat(90) + ".md", "夹带\n头.pdf", "程序.exe", "归档.zip"]) {
      await expect(uploadDeepSeekFile({ key, file, name, fetcher })).rejects.toBeInstanceOf(DeepSeekFileError);
    }
    for (const bad of ["", "..", "../", "https://example.invalid", "%2e%2e", "编号?", "f".repeat(257)]) {
      await expect(deleteDeepSeekFile({ key, id: bad, fetcher })).rejects.toMatchObject({ status: 400 });
    }
    for (const bad of ["", " ", "a\nb"]) {
      await expect(uploadDeepSeekFile({ key: bad, file, name: "示例.pdf", fetcher })).rejects.toMatchObject({ status: 401 });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("上传前按类型验证体积、数量和整批图片体积", () => {
    for (const [name, limit] of [["文档.pdf", 100], ["图.webp", 64], ["数据.csv", 32]] as const) {
      expect(() => validateDeepSeekFiles([{ name, size: limit * MiB }])).not.toThrow();
      for (const size of [0, -1, Number.NaN, limit * MiB + 1]) {
        expect(() => validateDeepSeekFiles([{ name, size }])).toThrow(DeepSeekFileError);
      }
    }
    const batch = (name: string, count: number, size = 1) => Array.from({ length: count }, () => ({ name, size }));
    expect(() => validateDeepSeekFiles([...batch("图片.jpg", 4, 50 * MiB), ...batch("文档.pdf", 20)])).not.toThrow();
    expect(() => validateDeepSeekFiles(batch("图片.jpg", 4, 51 * MiB))).toThrow("200 MiB");
    expect(() => validateDeepSeekFiles(batch("图片.gif", 601))).toThrow("600");
    expect(() => validateDeepSeekFiles(batch("文档.docx", 21))).toThrow("20");
  });

  it("不接受无效、超长或无法用于删除的文件响应", async () => {
    for (const data of ["{", "null", "[]", '{"id":".."}', '{"id":"a/b"}', '{"id":1}', '{"id":"abc","type":"folder"}', " ".repeat(65536) + '{"id":"f"}']) {
      const fetcher = async () => new Response(data);
      await expect(uploadDeepSeekFile({ key, file, name: "文档.txt", fetcher })).rejects.toMatchObject({ status: 502 });
    }
  });

  it("不重试、不回显网络异常或响应体中的账号信息", async () => {
    for (const status of [400, 401, 402, 403, 413, 429, 500, 503, 504, 0]) {
      const { fetcher, requests } = capture(() => {
        if (!status) throw new Error(key);
        return new Response(key, { status });
      });
      const promise = uploadDeepSeekFile({ key, file, name: "文档.pdf", fetcher });
      await expect(promise).rejects.toMatchObject({ status: status || 502 });
      await expect(promise).rejects.not.toThrow(key);
      expect(requests).toHaveLength(1);
    }
  });

  it("拒绝重定向或在成功结果中回显密钥的响应", async () => {
    const input = { key, file, name: "文档.pdf" };
    const redirected = Response.json({ id });
    Object.defineProperty(redirected, "redirected", { value: true });
    for (const result of [redirected, Response.json({ id: "file-" + key })]) {
      await expect(uploadDeepSeekFile({ ...input, fetcher: async () => result })).rejects.toMatchObject({ status: 502 });
    }
    const fetcher = async () => Response.json({ pages: [{ text: "摘要 " + key }] });
    await expect(recognizeDeepSeekFile({ ...input, fetcher })).rejects.toMatchObject({ status: 502 });
  });

  it("读取期间取消会终止流并释放读取锁", async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const fetcher = async () => new Response(body);
    const promise = uploadDeepSeekFile({ key, file, name: "文档.pdf", signal: controller.signal, fetcher });
    await vi.waitFor(() => expect(body.locked).toBe(true));
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError", status: 499 });
    expect(body.locked).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("同一进程的并发上传独立持有各自的密钥", async () => {
    const { fetcher, requests } = capture(() => Response.json({ id }));
    await Promise.all(["  1 ", "2"].map((key) => uploadDeepSeekFile({ key, file, name: "图片.gif", fetcher })));
    expect(requests.map(({ init }) => new Headers(init.headers).get("x-api-key"))).toEqual(["1", "2"]);
  });

  it("取消排队或上传中的请求，迟到的响应不进入消息", async () => {
    const controller = new AbortController();
    const { fetcher, requests } = capture(() => {
      controller.abort(new Error(key));
      return Response.json({ id });
    });
    const input = { key, file, name: "图片.jpg", signal: controller.signal, fetcher };
    await expect(uploadDeepSeekFile(input)).rejects.toMatchObject({ name: "AbortError", message: expect.not.stringContaining(key) });
    await expect(uploadDeepSeekFile(input)).rejects.toMatchObject({ name: "AbortError" });
    expect(requests).toHaveLength(1);
  });
});

describe("DeepSeek 独立文字识别", () => {
  it("使用独立的识别端点，按页序输出中文并提示截断", async () => {
    const payload = new TextEncoder().encode(JSON.stringify({
      page_count: 2,
      pages: [{ index: 0, text: "第一段", finish_reason: "stop" }, { index: 1, text: "第二段", finish_reason: "length" }],
    }));
    const { requests, fetcher } = capture(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of payload) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    })));
    expect(await recognizeDeepSeekFile({ key, name: "报告.pdf", file, fetcher })).toEqual({ text: "第一段\n\n第二段", truncated: true });
    expect(requests).toHaveLength(1);
    const [call] = requests;
    expect(call.url).toBe("https://api.deepseek.com/v1/tools/ocr");
    expect(call.init).toMatchObject({ method: "POST", redirect: "error", credentials: "omit" });
    expect(call.init.headers).toEqual({ Authorization: `Bearer ${key}` });
    const form = call.init.body as FormData;
    expect([...form.keys()]).toEqual(["purpose", "file"]);
    expect(form.get("purpose")).toBe("text_recognition");
    expect(form.get("file")).toMatchObject({ name: "报告.pdf" });
  });

  it("拒绝不受支持的输入、错页、缺页和空内容", async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(recognizeDeepSeekFile({ key, file, name: "笔记.md", fetcher })).rejects.toMatchObject({ status: 400 });
    expect(fetcher).not.toHaveBeenCalled();
    for (const raw of [
      {}, { pages: [] }, { pages: [{ text: " " }] }, { pages: [null] }, { pages: [{ text: "结果", index: 1 }] },
      { pages: [{ text: "结果", finish_reason: "error" }] }, { pages: [{ text: "结果" }], page_count: 2 },
    ]) {
      const request = recognizeDeepSeekFile({ key, file, name: "扫描件.tiff", fetcher: async () => Response.json(raw) });
      await expect(request).rejects.toBeInstanceOf(DeepSeekFileError);
    }
  });
});
