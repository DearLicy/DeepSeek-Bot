import { describe, expect, it, vi } from "vitest";

import { DeepSeekMessageError, streamDeepSeek, type DeepSeekEvent, type DeepSeekInput } from "./messages.ts";

const key = "fixture-private-value";
const request: DeepSeekInput = { key, model: "deepseek-flash", messages: [{ role: "user", content: "问题" }] };
const frame = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;
const start = (index: number, content: unknown) => frame({ type: "content_block_start", index, content_block: content });
const delta = (index: number, part: unknown) => frame({ type: "content_block_delta", index, delta: part });
const end = (index: number) => frame({ type: "content_block_stop", index });
const complete = frame({ type: "message_delta", delta: { stop_reason: "end_turn" } }) + frame({ type: "message_stop" });
const citation = (url: string, title?: string) => ({ type: "web_search_result_location", url, title });
const stream = (body: string | ReadableStream<Uint8Array>) =>
  new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
const bytes = (text: string) => new TextEncoder().encode(text);

async function collect(fetcher: typeof fetch, options?: Partial<DeepSeekInput>) {
  const output: DeepSeekEvent[] = [];
  for await (const event of streamDeepSeek({ ...request, ...options, fetcher })) output.push(event);
  return output;
}

describe("DeepSeek Messages requests", () => {
  it("keeps the credential on the official origin and includes the beta header for historical files", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(stream(complete));
    await collect(fetcher, {
      system: "system", thinking: true, effort: "high", search: true,
      messages: [
        { role: "user", content: [{ type: "document", source: { type: "file", file_id: "document-id" } }] },
        { role: "assistant", content: "看到了" },
        { role: "user", content: "继续" },
      ],
    });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://api.deepseek.com/anthropic/v1/messages");
    expect(init).toMatchObject({
      method: "POST", credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
      headers: { "x-api-key": key, "anthropic-beta": "files-api-2025-04-14", Accept: "text/event-stream" },
    });
    expect(JSON.parse(String(init?.body))).toMatchObject({
      stream: true, model: "deepseek-flash", system: "system", thinking: { type: "enabled" },
      output_config: { effort: "high" }, safety_check: { level: "high" },
      tools: [
        { type: "deepseek_read_url", name: "deepseek_read_url" },
        { type: "deepseek_web_search", name: "deepseek_web_search" },
      ],
    });
    expect(String(init?.body)).not.toContain(key);
  });

  it("turns off search and URL reading independently and drops stale effort when thinking is off", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(stream(complete));
    await collect(fetcher, { thinking: false, effort: "max", readUrls: false });
    const [, init] = fetcher.mock.calls[0]!;
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ thinking: { type: "disabled" }, tools: [] });
    expect(body).not.toHaveProperty("output_config");
    expect(init?.headers).not.toHaveProperty("anthropic-beta");
  });

  it("does not send requests with missing or invalid credentials", async () => {
    const fetcher = vi.fn<typeof fetch>();
    for (const invalid of [" ", "bad\nheader", "非 ASCII"]) {
      await expect(collect(fetcher, { key: invalid })).rejects.toMatchObject({ kind: "http", status: 401 });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("DeepSeek Messages streams", () => {
  it("assembles split UTF-8, multiline data, CR/LF and CRLF and counts cached inputs once", async () => {
    const sse = "\uFEFF: keep-alive\r\n\r\nevent: ping\rdata: {\"type\":\rdata: \"ping\"}\r\r" +
      frame({ type: "message_start", message: { usage: {
        input_tokens: 5, cache_creation_input_tokens: 2, cache_read_input_tokens: 8, output_tokens: 0,
      } } }) +
      start(0, { type: "thinking", thinking: "" }) +
      delta(0, { type: "thinking_delta", thinking: "推理🧪" }) +
      delta(0, { type: "signature_delta", signature: key }) + end(0) +
      start(1, { type: "server_tool_use", name: "deepseek_web_search",
        input: { action: "search", queries: ["查询"], signature: key } }) + end(1) +
      start(2, { type: "web_search_tool_result", content: [{ encrypted_content: key }] }) + end(2) +
      start(3, { type: "text", text: "答" }) + delta(3, { type: "text_delta", text: "案" }) + end(3) +
      frame({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { input_tokens: 5, output_tokens: 7 } }) +
      "event: message_stop\r\ndata: {\"type\":\"message_stop\"}\r\r";
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes(sse)) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const output = await collect(async () => stream(body), { search: true, thinking: true });
    expect(output).toEqual([
      { type: "thinking", text: "推理🧪" },
      { type: "search", name: "deepseek_web_search", input: { action: "search", queries: ["查询"] } },
      { type: "text", text: "答" }, { type: "text", text: "案" },
      { type: "done", stop: "max_tokens", inputTokens: 15, outputTokens: 7,
        uncachedInputTokens: 5, cacheCreationTokens: 2, cacheReadTokens: 8 },
    ]);
    expect(body.locked).toBe(false);
  });

  it("pairs interleaved web tool results by ID, including failures, without replaying tools", async () => {
    const sse = start(0, { type: "server_tool_use", id: "search_1", name: "deepseek_web_search",
      input: { action: "search", queries: ["one"] } }) + end(0) +
      start(1, { type: "server_tool_use", id: "read_1", name: "deepseek_read_url",
        input: { action: "read_link", url: "https://source.example/a" } }) + end(1) +
      start(2, { type: "web_fetch_tool_result", tool_use_id: "read_1", content: { type: "web_fetch_result" }, signature: key }) + end(2) +
      start(3, { type: "web_search_tool_result", tool_use_id: "search_1", content: [{ type: "web_search_tool_result_error" }] }) + end(3) +
      start(4, { type: "web_search_tool_result", tool_use_id: "search_1", content: [] }) + end(4) +
      start(5, { type: "web_search_tool_result", tool_use_id: "other", content: [] }) + end(5) +
      complete;
    const output = await collect(async () => stream(sse), { search: true });
    expect(output.slice(0, -1)).toEqual([
      { type: "search", name: "deepseek_web_search", id: "search_1", input: { action: "search", queries: ["one"] } },
      { type: "search", name: "deepseek_read_url", id: "read_1", input: { action: "read_link", url: "https://source.example/a" } },
      { type: "search_result", id: "read_1", ok: true },
      { type: "search_result", id: "search_1", ok: false },
    ]);
  });

  it("numbers safe references once per URL and preserves each block's trailing whitespace", async () => {
    const a = citation("https://source.example/a(b)", "一");
    const b = citation("https://source.example/b");
    const sse = start(0, { type: "text", text: "原文  \n", citations: [a, a] }) +
      [b, b, citation("javascript:alert(1)"), citation("https://user:pass@source.example"), citation("file:///tmp"),
        citation("https://source.example/\n#bad"), citation("https://source.example/" + key)]
        .map((source) => delta(0, { type: "citations_delta", citation: source })).join("") + end(0) +
      start(1, { type: "text", text: "继续", citations: [b] }) + end(1) + complete;
    const output = await collect(async () => stream(sse));
    expect(output.filter((x) => x.type === "citation")).toEqual([
      { type: "citation", index: 1, url: a.url, title: "一" },
      { type: "citation", index: 2, url: b.url, title: "source.example" },
    ]);
    expect(output.map((x) => x.type === "text" ? x.text : "").join("")).toBe(
      "原文[1](https://source.example/a%28b%29)[2](https://source.example/b)  \n继续[2](https://source.example/b)",
    );
  });

  it("redacts a credential reflected across two deltas", async () => {
    const sse = start(0, { type: "text", text: "echo " + key.slice(0, 9) }) +
      delta(0, { type: "text_delta", text: key.slice(9) }) + end(0) + complete;
    const output = await collect(async () => stream(sse));
    expect(output.map((x) => x.type === "text" ? x.text : "").join("")).toBe("echo [REDACTED]");
  });

  it.each([
    ["interrupted", frame({ type: "message_delta", delta: { stop_reason: "end_turn" } })],
    ["interrupted", "data: {\"type\":\"message_stop\"}\n"],
    ["protocol", "data: [DONE]\n\n"],
    ["protocol", start(0, { type: "text", text: "" }) + complete],
    ["protocol", "data: " + key + "\n\n"],
    ["stream", "event: error\ndata: " + key + "\n\n"],
    ["stream", frame({ error: { message: key } })],
    ["refusal", frame({ type: "message_delta", delta: { stop_reason: "refusal", stop_details: key } }) + complete],
  ])("does not finalize an invalid turn (%s)", async (kind, sse) => {
    const events: DeepSeekEvent[] = [];
    const run = async () => {
      for await (const event of streamDeepSeek({ ...request, fetcher: async () => stream(sse) })) events.push(event);
    };
    await expect(run()).rejects.toMatchObject({ kind, message: expect.not.stringContaining(key) });
    expect(events.some(({ type }) => type === "done")).toBe(false);
  });

  it("discards expired-key response bodies and never exposes upstream network errors", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes(key)); }, cancel });
    await expect(collect(async () => new Response(body, { status: 401, statusText: key }))).rejects.toMatchObject({
      kind: "http", status: 401, message: expect.not.stringContaining(key),
    });
    expect(cancel).toHaveBeenCalledOnce();
    await expect(collect(async () => new Response(key))).rejects.toMatchObject({
      kind: "protocol", message: expect.not.stringContaining(key),
    });
    await expect(collect(async () => { throw new Error(key); })).rejects.toMatchObject({
      kind: "network", message: expect.not.stringContaining(key),
    });
  });
});

describe("DeepSeek Messages cancellation", () => {
  function stall(prefix: string) {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes(prefix)); }, cancel });
    return { body, cancel, fetcher: async () => stream(body) };
  }
  const first = start(0, { type: "text", text: "开始" });

  it("stops a pending read even when the injected transport ignores the signal", async () => {
    const controller = new AbortController();
    const { fetcher, body, cancel } = stall(first);
    const events = streamDeepSeek({ ...request, fetcher, signal: controller.signal });
    expect((await events.next()).value).toMatchObject({ type: "text" });
    const pending = events.next();
    controller.abort(new Error(key));
    await expect(pending).rejects.toMatchObject({ name: "AbortError", message: expect.not.stringContaining(key) });
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it("drops a late successful response after the caller revoked the original request", async () => {
    const controller = new AbortController();
    const { body, cancel } = stall(first + end(0) + complete);
    const events = streamDeepSeek({
      ...request, signal: controller.signal,
      fetcher: async () => { controller.abort(key); return stream(body); },
    });
    await expect(events.next()).rejects.toMatchObject({ name: "AbortError", message: expect.not.stringContaining(key) });
    expect(body.locked).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("honors pre-cancellation without opening a request", async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(collect(fetcher, { signal: AbortSignal.abort(key) })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("cancels a still-open stream when the consumer exits or message_stop arrives", async () => {
    for (const prefix of [first, complete]) {
      const { fetcher, body, cancel } = stall(prefix);
      const events = streamDeepSeek({ ...request, fetcher });
      const result = await events.next();
      expect(result.value).toMatchObject({ type: prefix === first ? "text" : "done" });
      await events.return(undefined);
      expect(body.locked).toBe(false);
      expect(cancel).toHaveBeenCalledOnce();
    }
  });

  it("fails a silent stream and clears its deadline", async () => {
    vi.useFakeTimers();
    try {
      const { fetcher, body, cancel } = stall(first);
      const events = streamDeepSeek({ ...request, fetcher });
      await events.next();
      const pending = expect(events.next()).rejects.toMatchObject({ name: DeepSeekMessageError.name, kind: "timeout" });
      await vi.advanceTimersByTimeAsync(120_001);
      await pending;
      expect(body.locked).toBe(false);
      expect(cancel).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
