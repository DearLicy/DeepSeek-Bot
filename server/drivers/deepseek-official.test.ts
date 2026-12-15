import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProviderInstance, SendTurnInput } from "../contracts.ts";
import { forgetKey } from "../key-rejections.ts";
import { recordEvents } from "../testing/events.ts";
import { DeepSeekOfficialDriver as driver } from "./deepseek-official.ts";

const key = "official-fixture-only";
const official = "https://api.deepseek.com";
const modelsUrl = official + "/models";
const messagesUrl = official + "/anthropic/v1/messages";
const filesUrl = official + "/anthropic/v1/files";
const models = () => Response.json({ data: [
  { id: "deepseek-flash", name: "快速", input_modalities: ["text", "image"], context_window: 4096, effort: { supported_levels: ["low", "high", "max"] } },
  { id: "deepseek-v4-pro", name: "专业", input_modalities: ["text"], effort: { supported_levels: ["high", "max"] } },
] });
const frame = (data: object) => "data: " + JSON.stringify(data) + "\n\n";
const sse = (content: string | ReadableStream<Uint8Array>) => new Response(content, { headers: { "Content-Type": "text/event-stream" } });
const block = (index: number, content_block: object) => frame({ type: "content_block_start", index, content_block })
  + frame({ type: "content_block_stop", index });
const end = (stop_reason = "end_turn") => frame({ type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 6 } }) + frame({ type: "message_stop" });
const reply = () => sse(block(0, { type: "text", text: "完成" }) + end());
const setup = async (secret = key, enabled = true) => driver.create({
  instanceId: "deepseekOfficial", displayName: undefined, enabled, environment: { DEEPSEEK_API_KEY: secret },
  config: driver.defaultConfig(),
});
const run = async (provider: ProviderInstance, change: Partial<SendTurnInput> = {}) => {
  const log = recordEvents(provider.adapter);
  try {
    const { turnId } = await provider.adapter.sendTurn({ threadId: "会话", text: "问题", ...change });
    await log.until(event => event.type === "turn.completed" && event.turnId === turnId);
    return log.events.filter(event => event.turnId === turnId);
  } finally {
    log.stop();
  }
};

afterEach(() => {
  forgetKey(key);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("DeepSeek 官方聊天驱动", () => {
  it("仅从当前实例读取凭据，未配置或禁用时不联网，拒绝自定义地址", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "unrelated-system-key");
    const calls = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", calls);
    expect(() => driver.decodeConfig({ url: "https://other.example" })).toThrow();
    expect(() => driver.decodeConfig({ apiKey: key })).toThrow();
    expect(driver.install).toEqual({ settings: "connections" });
    for (const instance of [await setup(""), await setup(key, false)]) {
      try {
        await instance.refreshModels?.();
        expect(await instance.snapshot()).toMatchObject({ state: "unavailable" });
        await expect(instance.adapter.sendTurn({ threadId: "会话", text: "问题" })).rejects.toThrow();
        expect(instance.models.default).toBe("deepseek-flash");
        expect(instance.modelsUnconfirmed).toBe(true);
      } finally { await instance.dispose(); }
    }
    expect(calls).not.toHaveBeenCalled();
  });

  it("启动和并发刷新只读模型，临时故障保留上次目录，拒绝后可手动复查", async () => {
    const calls = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(models())
      .mockResolvedValueOnce(new Response(key, { status: 503 }))
      .mockResolvedValueOnce(new Response(key, { status: 401 }))
      .mockImplementation(async () => models());
    vi.stubGlobal("fetch", calls);
    const instance = await setup();
    try {
      await Promise.all([instance.startupModelRefresh, instance.refreshModels?.(), instance.refreshModels?.()]);
      expect(calls).toHaveBeenCalledTimes(1);
      expect(instance.models).toMatchObject({
        default: "deepseek-flash", options: [
          { id: "deepseek-flash", label: "快速", contextWindow: 4096, effortLevels: ["none", "low", "high", "max"] },
          { id: "deepseek-v4-pro", effortLevels: ["none", "high", "max"] },
        ],
      });
      const before = instance.models;
      await instance.refreshModels?.();
      expect(instance.models).toBe(before);
      expect(instance.modelsUnreadable).toBe("failed");
      await instance.refreshModels?.();
      expect(await instance.snapshot()).toMatchObject({ authenticated: false });
      expect(instance.modelsUnreadable).toBe("signedOut");
      await expect(instance.adapter.sendTurn({ threadId: "会话", text: "问题" })).rejects.toMatchObject({ code: "invalid_credentials" });
      await instance.refreshModels?.();
      expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true, billing: "metered" });
      expect(instance.modelsUnconfirmed).toBe(false);
      expect(instance.modelsUnreadable).toBeUndefined();
      expect(calls.mock.calls.every(([url]) => String(url) === modelsUrl)).toBe(true);
      expect(instance.generateText).toBeUndefined();
      expect(instance.generateMemoryText).toBeUndefined();
      expect(JSON.stringify([instance.models, await instance.snapshot()])).not.toContain(key);
    } finally { await instance.dispose(); }
  });

  it("使用原有上下文传递思考、搜索和引用，缓存与费用只按本轮终态上报一次", async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async url => String(url) === modelsUrl ? models() : sse(
      frame({ type: "message_start", message: { usage: { input_tokens: 8, cache_read_input_tokens: 9, cache_creation_input_tokens: 2 } } }) +
      block(0, { type: "thinking", thinking: "分步核对", signature: key }) +
      block(1, { type: "text", text: "答" }) +
      block(2, { type: "server_tool_use", id: "s1", name: "deepseek_web_search", input: { action: "search", queries: ["资料"] } }) +
      block(3, { type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", encrypted_content: key }] }) +
      block(4, { type: "text", text: "案", citations: [{ type: "web_search_result_location", url: "https://source.example/a" }] }) + end(),
    ));
    vi.stubGlobal("fetch", request);
    const instance = await setup();
    try {
      await instance.startupModelRefresh;
      const events = await run(instance, {
        system: "你是研究员", transcript: [{ role: "user", text: "前情" }, { role: "assistant", text: "回复[1](https://source.example/old)" }],
        deepseek: { search: true, thinking: true, readUrls: false }, effort: "high",
      });
      expect(request).toHaveBeenCalledTimes(2);
      const [url, init] = request.mock.calls[1]!;
      expect(url).toBe(messagesUrl);
      expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { "x-api-key": key } });
      expect(JSON.parse(String(init?.body))).toMatchObject({
        model: "deepseek-flash", system: "你是研究员", messages: [
          { role: "user", content: "前情" }, { role: "assistant", content: "回复" }, { role: "user", content: "问题" },
        ],
        thinking: { type: "enabled" }, output_config: { effort: "high" }, tools: [{ name: "deepseek_web_search" }],
      });
      expect(events.map(event => event.type)).toEqual([
        "turn.started", "session.started", "content.delta", "content.delta", "item.started", "item.completed",
        "content.delta", "content.delta", "thread.token-usage.updated", "item.completed", "turn.completed",
      ]);
      expect(events[2]).toMatchObject({ streamKind: "reasoning_text", delta: "分步核对" });
      expect(events[4]).toMatchObject({ itemType: "tool", title: "联网搜索" });
      expect(events[5]).toMatchObject({ itemType: "tool", itemId: events[4]!.itemId, ok: true });
      expect(events[8]).toMatchObject({ input: 19, cachedInput: 9, output: 6, contextWindow: 4096, contextTokens: 25 });
      const textId = events[3]!.itemId;
      expect(events[6]!.itemId).toBe(textId);
      expect(events[9]).toMatchObject({ itemType: "assistant_text", text: "答案[1](https://source.example/a)", itemId: textId });
      expect(events[10]).toMatchObject({ ok: true, stopReason: "end_turn", usage: { input: 19, output: 6, cachedInput: 9 } });
      expect(new Set(events.map(event => event.eventId)).size).toBe(events.length);
      expect(JSON.stringify(events)).not.toContain(key);
    } finally { await instance.dispose(); }
  });

  it("关闭思考时不发送上次的档位，访客和工具限制不能重新打开联网", async () => {
    const calls = vi.fn<typeof fetch>().mockImplementation(async url => String(url) === modelsUrl ? models() : reply());
    vi.stubGlobal("fetch", calls);
    const instance = await setup();
    try {
      await instance.startupModelRefresh;
      const scopes: Partial<SendTurnInput>[] = [{ guestConfined: true }, { linkLimited: true }, { toolScope: { deny: ["native:*"] } }];
      for (const scope of scopes) {
        await run(instance, {
          ...scope,
          model: "deepseek-v4-pro", effort: "high", deepseek: { thinking: false, search: true, readUrls: true },
        });
        const body = JSON.parse(String(calls.mock.calls.at(-1)?.[1]?.body));
        expect(body).toMatchObject({ model: "deepseek-v4-pro", thinking: { type: "disabled" }, tools: [] });
        expect(body).not.toHaveProperty("output_config");
      }
      const unavailable = await run(instance, { effort: "low", model: "deepseek-v4-pro" });
      expect(unavailable.at(-1)).toMatchObject({ ok: false });
      const missing = await run(instance, { model: "old-model" });
      expect(missing.at(-1)).toMatchObject({ ok: false });
      expect(calls).toHaveBeenCalledTimes(4);
    } finally { await instance.dispose(); }
  });

  it.each(["断流", "拒绝", "空正文", "权限", "余额"] as const)("遇到%s不会保存临时回复或自动重发", async scenario => {
    const partial = block(0, { type: "thinking", thinking: "分析" }) + block(1, { type: "text", text: "部分内容" });
    const calls = vi.fn<typeof fetch>().mockImplementation(async url => {
      if (String(url) === modelsUrl) return models();
      if (scenario === "权限") return new Response(key, { status: 401 });
      if (scenario === "余额") return new Response(key, { status: 402 });
      if (scenario === "空正文") return sse(end());
      return sse(partial + (scenario === "拒绝" ? end("refusal") : ""));
    });
    vi.stubGlobal("fetch", calls);
    const instance = await setup();
    try {
      await instance.startupModelRefresh;
      const events = await run(instance);
      expect(events.some(event => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
      expect(events.at(-2)).toMatchObject({ type: "runtime.error", terminal: true });
      expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: scenario === "拒绝" ? "refusal" : "error" });
      if (scenario === "权限") expect(await instance.snapshot()).toMatchObject({ authenticated: false });
      if (scenario === "余额") expect(events.at(-2)).toMatchObject({ limit: "credits" });
      expect(JSON.stringify(events)).not.toContain(key);
      expect(calls).toHaveBeenCalledTimes(2);
    } finally { await instance.dispose(); }
  });

  it("中止只影响对应轮次，不阻塞另一会话，重新发送不会继承旧流", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(block(0, { type: "text", text: "待定" }))); },
      cancel,
    });
    const calls = vi.fn<typeof fetch>().mockResolvedValueOnce(models()).mockResolvedValueOnce(sse(stream)).mockImplementation(async () => reply());
    vi.stubGlobal("fetch", calls);
    const instance = await setup();
    const log = recordEvents(instance.adapter);
    try {
      await instance.startupModelRefresh;
      const { turnId } = await instance.adapter.sendTurn({ threadId: "甲", text: "问题" });
      await log.until(event => event.type === "content.delta");
      await expect(instance.adapter.sendTurn({ threadId: "甲", text: "重复" })).rejects.toThrow();
      await instance.adapter.interruptTurn("甲", "过期请求");
      expect(instance.adapter.hasSession("甲")).toBe(true);
      const parallel = await run(instance, { threadId: "乙" });
      expect(parallel.at(-1)).toMatchObject({ ok: true });
      await instance.adapter.interruptTurn("甲", turnId);
      expect(cancel).toHaveBeenCalledTimes(1);
      const first = log.events.filter(event => event.turnId === turnId);
      expect(first.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "interrupted" });
      expect(first.some(event => event.type === "runtime.error")).toBe(false);
      expect(instance.adapter.hasSession("甲")).toBe(false);
      const next = await run(instance, { threadId: "甲" });
      expect(next.at(-2)).toMatchObject({ type: "item.completed", text: "完成" });
      expect(next.at(-1)).toMatchObject({ ok: true });
    } finally { log.stop(); await instance.dispose(); }
  });
});

describe("官方聊天附件", () => {
  it.each(["发送成功", "第二个上传失败", "对话拒绝"] as const)("在%s后按原账号释放已上传文件", async mode => {
    const directory = await mkdtemp(join(tmpdir(), "deepseek-files-"));
    const image = join(directory, "fixture.png");
    const note = join(directory, "note.md");
    const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBv0AAAAASUVORK5CYII=", "base64");
    const text = "测试文件";
    const removed: string[] = [];
    const names: string[] = [];
    const calls = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (url === modelsUrl) return models();
      if (url === filesUrl) {
        const data = init?.body as FormData;
        const file = data.get("file") as File;
        names.push(file.name);
        if (mode === "第二个上传失败" && names.length === 2) return new Response(key, { status: 422 });
        return Response.json({ id: "upload_" + names.length, type: "file" });
      }
      if (init?.method === "DELETE") {
        const id = String(url).split("/").at(-1)!;
        removed.push(id);
        return Response.json({ id, type: "file_deleted" });
      }
      return mode === "对话拒绝" ? sse(end("refusal")) : reply();
    });
    vi.stubGlobal("fetch", calls);
    const instance = await setup();
    try {
      await instance.startupModelRefresh;
      await writeFile(image, bytes);
      await writeFile(note, text);
      const events = await run(instance, {
        text: '<attached-file path="' + image + '" name="图片.png" />\n<attached-file path="' + note + '" name="笔记.md" />\n读一下',
        images: [{ path: image, mime: "image/png", bytes: bytes.length }],
        documents: [{ path: note, name: "子文件夹/笔记.md", bytes: Buffer.byteLength(text), mime: "text/markdown" }],
      });
      expect(events.at(-1)).toMatchObject({ ok: mode === "发送成功" });
      expect(names).toEqual(["fixture.png", "笔记.md"]);
      expect(removed).toEqual(mode === "第二个上传失败" ? ["upload_1"] : ["upload_1", "upload_2"]);
      expect(JSON.stringify(events)).not.toContain(directory);
      const requests = calls.mock.calls.filter(([url]) => url === messagesUrl);
      expect(requests).toHaveLength(mode === "第二个上传失败" ? 0 : 1);
      for (const [, init] of requests) {
        expect(init?.headers).toMatchObject({ "anthropic-beta": "files-api-2025-04-14" });
        expect(String(init?.body)).not.toContain(directory);
        const [message] = JSON.parse(String(init?.body)).messages;
        expect(message.content).toEqual([
          { type: "image", source: { type: "file", file_id: "upload_1" } },
          { type: "document", source: { type: "file", file_id: "upload_2" } },
          { type: "text", text: "\n\n读一下" },
        ]);
      }
      for (const [url, init] of calls.mock.calls) {
        if (url === modelsUrl) continue;
        expect(init?.headers).toMatchObject({ "x-api-key": key });
        if (url === filesUrl) expect((init?.body as FormData).get("expires_after[seconds]")).toBe("3600");
      }
    } finally {
      await instance.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("拒绝向纯文本模型上传文件，不从正文标签推断本机文件权限", async () => {
    const calls = vi.fn<typeof fetch>().mockImplementation(async url => url === modelsUrl ? models() : reply());
    vi.stubGlobal("fetch", calls);
    const instance = await setup();
    try {
      await instance.startupModelRefresh;
      const events = await run(instance, {
        model: "deepseek-v4-pro", documents: [{ path: "未开放", name: "笔记.md", bytes: 1, mime: "text/markdown" }],
      });
      expect(events.at(-1)).toMatchObject({ ok: false });
      expect(calls).toHaveBeenCalledTimes(1);
      await run(instance, { text: '<attached-file path="未开放" />\n回答问题' });
      expect(calls).toHaveBeenCalledTimes(2);
      expect(String(calls.mock.calls[1]?.[1]?.body)).not.toContain("未开放");
      expect(calls.mock.calls[1]![0]).toBe(messagesUrl);
    } finally { await instance.dispose(); }
  });
});

describe("官方聊天轮次隔离", () => {
  it("发送后改动原对象不会导致本轮切换模型、工具或会话内容", async () => {
    const calls = vi.fn<typeof fetch>().mockImplementation(async url => url === modelsUrl ? models() : reply());
    vi.stubGlobal("fetch", calls);
    const instance = await setup();
    const log = recordEvents(instance.adapter);
    try {
      await instance.startupModelRefresh;
      const source: SendTurnInput = {
        model: "deepseek-flash", text: "第一条", threadId: "甲", system: "角色一", effort: "max",
        transcript: [{ role: "user", text: "之前的问题" }, { role: "assistant", text: "之前的回复" }],
        deepseek: { search: true, readUrls: false },
      };
      const sending = instance.adapter.sendTurn(source);
      source.text = "第二条";
      source.model = "deepseek-v4-pro";
      source.effort = "none";
      source.deepseek!.search = false;
      source.transcript![0]!.text = "其他会话";
      const { turnId } = await sending;
      await log.until(event => event.type === "turn.completed" && event.turnId === turnId);
      const request = JSON.parse(String(calls.mock.calls[1]?.[1]?.body));
      expect(request).toMatchObject({
        model: "deepseek-flash", system: "角色一", thinking: { type: "enabled" }, output_config: { effort: "max" },
        tools: [{ name: "deepseek_web_search" }], messages: [
          { role: "user", content: "之前的问题" }, { role: "assistant", content: "之前的回复" }, { role: "user", content: "第一条" },
        ],
      });
    } finally { log.stop(); await instance.dispose(); }
  });

  it("跨内容块回显密钥也不会泄露到正文、实时消息或错误记录", async () => {
    const [left, right] = [key.slice(0, 8), key.slice(8)];
    const calls = vi.fn<typeof fetch>().mockImplementation(async url => url === modelsUrl ? models() : sse(
      block(0, { type: "text", text: "回显 " + left }) + block(1, { type: "text", text: right }) + end(),
    ));
    vi.stubGlobal("fetch", calls);
    const instance = await setup();
    try {
      await instance.startupModelRefresh;
      const events = await run(instance);
      expect(events.at(-1)).toMatchObject({ ok: true });
      expect(JSON.stringify(events)).not.toContain(left);
      expect(JSON.stringify(events)).not.toContain(right);
      expect(events.at(-2)).toMatchObject({ text: "回显 [redacted]" });
    } finally { await instance.dispose(); }
  });

  it("停止整组正在运行的请求时，已上传的临时文件会用原凭据单独删除", async () => {
    const directory = await mkdtemp(join(tmpdir(), "deepseek-stop-"));
    const note = join(directory, "note.txt");
    const calls = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (url === modelsUrl) return models();
      if (url === filesUrl) return Response.json({ type: "file", id: "pending_file" });
      if (init?.method === "DELETE") return Response.json({ type: "file_deleted", id: "pending_file" });
      return sse(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(block(0, { type: "text", text: "临时内容" }))); },
      }));
    });
    vi.stubGlobal("fetch", calls);
    const instance = await setup();
    const log = recordEvents(instance.adapter);
    try {
      await instance.startupModelRefresh;
      await writeFile(note, "a");
      await instance.adapter.sendTurn({
        threadId: "甲", text: "读一下", documents: [{ path: note, name: "note.txt", mime: "text/plain", bytes: 1 }],
      });
      await log.until(event => event.type === "content.delta");
      await instance.adapter.stopAll();
      expect(log.events.at(-1)).toMatchObject({ ok: false, stopReason: "interrupted" });
      expect(calls.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);
      const [url, init] = calls.mock.calls[3]!;
      expect(url).toBe(filesUrl + "/pending_file");
      expect(init).toMatchObject({ method: "DELETE", headers: { "x-api-key": key } });
      expect(init?.signal?.aborted).toBe(false);
    } finally {
      log.stop();
      await instance.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
