import { describe, expect, it, vi } from "vitest";
import { readDeepSeekJson } from "./json.ts";
import {
  DEFAULT_DEEPSEEK_MODEL, DeepSeekModelsError, fallbackDeepSeekModels, fetchDeepSeekModels, parseDeepSeekModels,
} from "./models.ts";

const key = "fixture-credential";
const catalog = JSON.stringify({ data: [{ id: "flash", name: "快速模型" }] });

describe("DeepSeek 官方模型目录", () => {
  it("保留账号返回的顺序和能力，跳过无效、重复及不提供文本输出的模型", () => {
    const models = parseDeepSeekModels({ object: "list", data: [
      { id: " flash ", name: " 快速模型 ", input_modalities: ["text", "image", "image", "unknown"], output_modalities: ["text"],
        effort: { supported_levels: ["none", "high", "low", "max", "max", "", "other"], default_level: "low" },
        context_window: 65_536, max_output_tokens: 8_192,
        api_capabilities: { anthropic_messages: { system_prompt_update: "in-history", tool_update: "addition-only" } } },
      { id: "voice", output_modalities: ["audio"] }, { id: "flash", name: "重复" },
      { id: "bad", output_modalities: "text" }, { id: " " }, { id: "../abc" }, { id: "ab\ncd" }, null,
      { id: "old" },
    ] });
    expect(models).toEqual([
      { id: "flash", label: "快速模型", inputModalities: ["text", "image"], outputModalities: ["text"],
        efforts: ["high", "low", "max"], defaultEffort: "low", contextWindow: 65_536, maxOutputTokens: 8_192,
        anthropicMessages: { systemPromptUpdate: "in-history", toolUpdate: "addition-only" } },
      { id: "old", label: "old", inputModalities: ["text"], outputModalities: ["text"], efforts: [] },
    ]);
  });

  it("丢弃异常标签、无效长度、未知的协议行为和不支持的默认档位", () => {
    const [model] = parseDeepSeekModels({ data: [{
      id: DEFAULT_DEEPSEEK_MODEL, name: "模型\u202E名称", context_window: -1, max_output_tokens: Number.MAX_VALUE,
      effort: { default_level: "max", supported_levels: ["low"] },
      api_capabilities: { anthropic_messages: { tool_update: "unknown", system_prompt_update: "leading-only" } },
    }] });
    expect(model.label).toBe(DEFAULT_DEEPSEEK_MODEL);
    expect(model.inputModalities).toEqual(["text"]);
    expect(model.efforts).toEqual(["low"]);
    expect(model.defaultEffort).toBeUndefined();
    expect(model.contextWindow).toBeUndefined();
    expect(model.maxOutputTokens).toBeUndefined();
    expect(model.anthropicMessages).toBeUndefined();
    for (const payload of [undefined, null, [], {}, { data: "invalid" }]) expect(parseDeepSeekModels(payload)).toEqual([]);
  });

  it("离线时默认 Flash，并且目录的改动不会在不同账号间传播", () => {
    const [flash, pro] = fallbackDeepSeekModels();
    expect(flash.id).toBe(DEFAULT_DEEPSEEK_MODEL);
    expect(flash.inputModalities).toContain("image");
    expect(pro.id).toBe("deepseek-v4-pro");
    expect(pro.inputModalities).not.toContain("image");
    flash.efforts.pop();
    expect(fallbackDeepSeekModels()[0].efforts).toEqual(["low", "high", "max"]);
    expect(pro.efforts).toEqual(["low", "high", "max"]);
  });
});

describe("官方模型发现", () => {
  it("只向官方地址发送一次凭据，支持跨字节分片的中文名称", async () => {
    const bytes = new TextEncoder().encode(catalog);
    const fetcher = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    })));
    const models = await fetchDeepSeekModels({ key: "  " + key + " ", fetcher });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith("https://api.deepseek.com/models", {
      method: "GET", credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
      headers: { Authorization: "Bearer " + key, Accept: "application/json" }, signal: expect.any(AbortSignal),
    });
    expect(models[0].label).toBe("快速模型");
    expect(JSON.stringify(models)).not.toContain(key);
  });

  it("空密钥、无效请求头或提前取消都不会联网", async () => {
    const fetcher = vi.fn(async () => new Response(catalog));
    for (const invalid of [" ", "ab\r\ncd", "ab cd"]) {
      await expect(fetchDeepSeekModels({ key: invalid, fetcher })).rejects.toMatchObject({ status: 401 });
    }
    await expect(fetchDeepSeekModels({ key, signal: AbortSignal.abort(), fetcher })).rejects.toMatchObject({ status: 499 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([401, 403, 429, 500])("保留 HTTP %i 分类，取消读取上游错误正文", async (status) => {
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    const fetcher = async () => new Response(body, { status, statusText: key });
    await expect(fetchDeepSeekModels({ key, fetcher })).rejects.toMatchObject({ status, message: expect.not.stringContaining(key) });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("上游返回无效数据或回显密钥时不向调用方暴露正文，也不伪造成功的离线目录", async () => {
    for (const raw of [key, '{"data":[]}', JSON.stringify({ data: [{ id: "m", name: "Bearer " + key }] }),
      JSON.stringify({ data: [{ id: key }] })]) {
      const result = fetchDeepSeekModels({ key, fetcher: async () => new Response(raw) });
      await expect(result).rejects.toBeInstanceOf(DeepSeekModelsError);
      await expect(result).rejects.toMatchObject({ status: 502, message: expect.not.stringContaining(key) });
    }
    const network = fetchDeepSeekModels({ key, fetcher: async () => { throw new TypeError(key); } });
    await expect(network).rejects.toMatchObject({ status: 502, message: expect.not.stringContaining(key) });
  });

  it("不能把重定向后的成功响应作为官方模型目录", async () => {
    const response = new Response(catalog);
    Object.defineProperty(response, "redirected", { value: true });
    await expect(fetchDeepSeekModels({ key, fetcher: async () => response })).rejects.toThrow("重定向");
  });

  it("正在读取内容时切换账号，即使旧请求返回有效数据也要丢弃", async () => {
    const previous = new AbortController();
    const fetcher = async () => new Response(new ReadableStream({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode(catalog));
        controller.close();
        previous.abort(key);
      },
    }, { highWaterMark: 0 }));
    await expect(fetchDeepSeekModels({ key, fetcher, signal: previous.signal }))
      .rejects.toMatchObject({ status: 499, message: expect.not.stringContaining(key) });
  });

  it("超时中断仍在等待的读取，对外显示独立的超时状态", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const cancel = vi.fn();
    const body = new ReadableStream({
      pull() { deadline.abort(); },
      cancel,
    }, { highWaterMark: 0 });
    try {
      await expect(fetchDeepSeekModels({ key, fetcher: async () => new Response(body) }))
        .rejects.toMatchObject({ status: 504 });
      expect(timeout).toHaveBeenCalledWith(15_000);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(body.locked).toBe(false);
    } finally {
      timeout.mockRestore();
    }
  });

  it("读取超限直接取消流并释放锁", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(1_048_577)); },
      cancel,
    });
    await expect(fetchDeepSeekModels({ key, fetcher: async () => new Response(body) })).rejects.toThrow("超过大小限制");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });
});

describe("共享 JSON 响应读取", () => {
  it("以实际解码字节为准，支持恰好达到上限的多字节文本", async () => {
    const source = JSON.stringify("中文");
    const bytes = new TextEncoder().encode(source).length;
    const response = () => new Response(source, { headers: { "Content-Length": "1" } });
    await expect(readDeepSeekJson(response(), bytes)).resolves.toBe("中文");
    await expect(readDeepSeekJson(response(), bytes - 1)).rejects.toMatchObject({ kind: "too-large" });
  });

  it("拒绝无效的 UTF-8、空响应以及被取消的读取，不转发底层错误", async () => {
    const malformed = new Response(Uint8Array.of(0x22, 0xff, 0x22));
    await expect(readDeepSeekJson(malformed, 16)).rejects.toMatchObject({ kind: "invalid" });
    await expect(readDeepSeekJson(new Response(null), 16)).rejects.toMatchObject({ kind: "invalid" });
    const response = new Response(key);
    await expect(readDeepSeekJson(response, 32, AbortSignal.abort(key)))
      .rejects.toMatchObject({ kind: "aborted", message: expect.not.stringContaining(key) });
    expect(response.body?.locked).toBe(false);
  });
});
