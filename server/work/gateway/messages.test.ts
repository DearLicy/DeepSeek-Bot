import { describe, expect, it } from "vitest";
import { messagesAdapter as adapter } from "./messages.ts";
import { GatewayInputError, type Payload } from "./protocol.ts";

const schema = { type: "object", properties: { path: { type: "string" } } };
const request = {
  model: "selected",
  messages: [{ role: "user", content: "读取文件" }],
  tools: [{ name: "Read", description: "读取文件", input_schema: schema }],
};
const call = (id: string, args: string, name = "Read") => ({ type: "function", id, function: { name, arguments: args } });
const chunk = (delta: Payload, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
const result = (message: Payload, finish = "stop") => ({ choices: [{ message, finish_reason: finish }] });

async function* chunks(values: Payload[]) {
  yield* values;
}

async function frames(values: Payload[], events: Payload[] = []) {
  for await (const data of adapter.stream(chunks(values), request)) {
    const [header, body, ...tail] = data.split("\n");
    expect(tail).toEqual(["", ""]);
    expect(body.startsWith("data: ")).toBe(true);
    const event: Payload = JSON.parse(body.slice(6));
    expect(header).toBe("event: " + event.type);
    events.push(event);
  }
  return events;
}

describe("工作引擎的消息转换", () => {
  it("只传当前任务的系统提示、文本和函数声明，过滤私有字段", () => {
    const mapped = adapter.toChat({
      ...request, stream: true, max_tokens: 512, temperature: 0, top_p: 1, stop_sequences: ["停止"],
      output_config: { effort: "high" }, thinking: { type: "adaptive" },
      system: [{ type: "text", text: "中文", cache_control: { type: "ephemeral" } }, { type: "text", text: "简洁" }],
      metadata: { user_id: "private" }, api_key: "private",
      tool_choice: { type: "tool", name: "Read", disable_parallel_tool_use: true },
    });
    expect(mapped).toEqual({
      model: "selected", stream: true, stream_options: { include_usage: true },
      messages: [{ role: "system", content: "中文\n\n简洁" }, ...request.messages],
      max_tokens: 512, temperature: 0, top_p: 1, stop: ["停止"], reasoning_effort: "high",
      tools: [{ type: "function", function: { name: "Read", description: "读取文件", parameters: schema } }],
      tool_choice: { type: "function", function: { name: "Read" } }, parallel_tool_calls: false,
    });
  });

  it("并行工具按标识配对，结果排在下一条用户消息前，历史签名和思考留在原渠道", () => {
    const mapped = adapter.toChat({
      ...request, tool_choice: { type: "any" },
      messages: [
        ...request.messages,
        { role: "assistant", content: [
          { type: "thinking", thinking: "private", signature: "private" },
          { type: "redacted_thinking", data: "private" },
          { type: "text", text: "正在查看" },
          { type: "tool_use", id: "a", name: "Read", input: { path: "甲" } },
          { type: "tool_use", id: "b", name: "Read", input: { path: "乙" } },
        ] },
        { role: "user", content: [
          { type: "tool_result", tool_use_id: "b", is_error: true, content: "未找到" },
          { type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "正文" }] },
          { type: "text", text: "继续" },
        ] },
      ],
    });
    expect(mapped.tool_choice).toBe("required");
    expect(mapped.messages).toEqual([
      ...request.messages,
      { role: "assistant", content: "正在查看", tool_calls: [call("a", '{"path":"甲"}'), call("b", '{"path":"乙"}')] },
      { role: "tool", tool_call_id: "b", content: "工具执行失败\n未找到" },
      { role: "tool", tool_call_id: "a", content: "正文" },
      { role: "user", content: "继续" },
    ]);
  });

  it("把长工具名映射到函数名，本轮调用与下一轮历史使用同一名称", () => {
    const name = "mcp__本地文档__" + "Read".repeat(20);
    const named = {
      ...request, tools: [{ name, input_schema: schema, strict: true }], tool_choice: { type: "tool", name },
      output_config: { format: { type: "json_schema", schema } },
    };
    const mapped = adapter.toChat(named);
    const alias = (mapped.tool_choice as { function: { name: string } }).function.name;
    expect(alias).toMatch(/^[\w-]{1,64}$/);
    expect(mapped.tools).toEqual([{ type: "function", function: { name: alias, parameters: schema, strict: true } }]);
    expect(mapped.response_format).toEqual({ type: "json_schema", json_schema: { name: "result", schema, strict: true } });
    const action = call("tool_01", '{"path":"甲"}', alias);
    const reply = adapter.fromChat(result({ tool_calls: [action] }, "tool_calls"), named);
    expect(reply.content).toEqual([{ type: "tool_use", id: "tool_01", name, input: { path: "甲" } }]);
    const next = adapter.toChat({ ...named, messages: [
      ...named.messages, reply,
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tool_01", content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
      ] }] },
    ] });
    expect(next.messages).toEqual([
      ...request.messages,
      { role: "assistant", content: null, tool_calls: [action] },
      { role: "tool", tool_call_id: "tool_01", content: "" },
      { role: "user", content: [
        { type: "text", text: "工具结果图片 tool_01" },
        { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
      ] },
    ]);
  });

  it("只转内嵌图片，不携带原渠道文件引用或远程链接", () => {
    const withImage = (source: Payload) => adapter.toChat({
      ...request, messages: [{ role: "user", content: [{ type: "image", source }] }],
    });
    expect(withImage({ type: "base64", media_type: "image/png", data: "QUJD" }).messages).toEqual([
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } }] },
    ]);
    expect(() => withImage({ type: "file", file_id: "private" })).toThrow(GatewayInputError);
    expect(() => withImage({ type: "url", url: "https://example.com" })).toThrow(GatewayInputError);
  });

  it("拒绝未支持的服务端工具、丢失或重复的工具结果", () => {
    const invocation = { role: "assistant", content: [{ type: "tool_use", id: "a", name: "Read", input: {} }] };
    const response = { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "已读取" }] };
    expect(() => adapter.toChat({ ...request, tools: [{ type: "web_search", name: "search" }] })).toThrow(GatewayInputError);
    for (const messages of [[invocation], [response], [invocation, response, response]]) {
      expect(() => adapter.toChat({ ...request, messages })).toThrow(GatewayInputError);
    }
  });

  it("普通回复保留思考、文本、函数输入和缓存使用量，标识和模型来自本轮", () => {
    const reply = adapter.fromChat({
      ...result({ reasoning_content: "分析", content: "查看", tool_calls: [call("a", '{"path":"中文"}')] }, "tool_calls"),
      id: "private", model: "private",
      usage: { prompt_tokens: 30, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens: 5 },
    }, request);
    expect(reply).toEqual({
      id: expect.stringMatching(/^msg_[a-f0-9]+$/), type: "message", model: "selected", role: "assistant",
      content: [
        { type: "thinking", thinking: "分析", signature: "" },
        { type: "text", text: "查看" },
        { type: "tool_use", id: "a", name: "Read", input: { path: "中文" } },
      ],
      stop_reason: "tool_use", stop_sequence: null,
      usage: { input_tokens: 20, cache_read_input_tokens: 10, output_tokens: 5 },
    });
  });

  it("截断和拒答都不交付残缺工具", () => {
    const message = { content: "停止", tool_calls: [call("a", "{")] };
    expect(adapter.fromChat(result(message, "length"), request)).toMatchObject({
      stop_reason: "max_tokens", content: [{ type: "text", text: "停止" }],
    });
    expect(adapter.fromChat(result(message, "content_filter"), request)).toMatchObject({
      stop_reason: "refusal", content: [{ type: "text", text: "停止" }],
    });
  });

  it("校验整批工具、强制选择和参数对象，错误不带厂商内容", () => {
    for (const tool_calls of [
      [call("a", "private")], [call("a", "[]")], [call("a", "{}", "Other")], [call("a", "{}"), call("a", "{}")], [],
    ]) {
      expect(() => adapter.fromChat(result({ tool_calls }, "tool_calls"), request)).toThrow("模型返回的消息或工具调用不完整");
    }
    expect(() => adapter.fromChat(result({ tool_calls: [call("a", "{}")] }), { ...request, tool_choice: { type: "none" } }))
      .toThrow(GatewayInputError);
    expect(() => adapter.fromChat(result({ content: "跳过" }), { ...request, tool_choice: { type: "any" } }))
      .toThrow(GatewayInputError);
    expect(() => adapter.fromChat(result({ tool_calls: [call("a", "{}"), call("b", "{}")] }), {
      ...request, tool_choice: { type: "auto", disable_parallel_tool_use: true },
    })).toThrow(GatewayInputError);
    expect(() => adapter.fromChat({ error: { message: "private" } }, request)).toThrow("模型返回的消息或工具调用不完整");
  });
});

describe("消息事件流", () => {
  it("中文按原分片发出，思考和正文各有独立索引，累计用量只取最终值", async () => {
    const events = await frames([
      { ...chunk({ role: "assistant" }), usage: { prompt_tokens: 12, completion_tokens: 0 } },
      chunk({ reasoning_content: "先核对" }), chunk({ content: "你" }), chunk({ content: "好\n\n世界" }),
      chunk({}, "stop"),
      { choices: [], usage: { prompt_tokens: 12, prompt_cache_hit_tokens: 7, completion_tokens: 6 } },
    ]);
    expect(events).toEqual([
      { type: "message_start", message: expect.objectContaining({
        model: request.model, content: [], stop_reason: null, usage: expect.objectContaining({ input_tokens: 12 }),
      }) },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "先核对" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "你" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "好\n\n世界" } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { input_tokens: 5, cache_read_input_tokens: 7, output_tokens: 6 } },
      { type: "message_stop" },
    ]);
  });

  it("交错的工具分片按原下标重组，每个工具只开始和结束一次", async () => {
    const events = await frames([
      chunk({ content: "并行查看" }),
      chunk({ tool_calls: [{ index: 1, ...call("b", '{"path":') }, { index: 0, ...call("a", '{"path":"') }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '甲"}' } }] }),
      chunk({ tool_calls: [{ index: 1, function: { arguments: '"乙"}' } }] }, "tool_calls"),
    ]);
    expect(events.filter(event => event.type === "content_block_start").map(event => event.content_block)).toEqual([
      { type: "text", text: "" }, { type: "tool_use", id: "a", name: "Read", input: {} },
      { type: "tool_use", id: "b", name: "Read", input: {} },
    ]);
    expect(events.filter(event => event.type === "content_block_stop").map(event => event.index)).toEqual([0, 1, 2]);
    expect(events.filter(event => event.type === "content_block_delta" && event.index !== 0).map(event => event.delta)).toEqual([
      { type: "input_json_delta", partial_json: '{"path":"' }, { type: "input_json_delta", partial_json: '甲"}' },
      { type: "input_json_delta", partial_json: '{"path":' }, { type: "input_json_delta", partial_json: '"乙"}' },
    ]);
    expect(events.at(-2)).toMatchObject({ type: "message_delta", delta: { stop_reason: "tool_use" } });
    expect(events.at(-1)).toEqual({ type: "message_stop" });
  });

  it("缺少终止原因、上游报错或参数损坏时不发工具或成功结束事件", async () => {
    const pending = chunk({ tool_calls: [{ index: 0, ...call("a", "{}") }] });
    for (const values of [
      [], [pending], [pending, { error: { message: "private" } }],
      [pending, chunk({ tool_calls: [{ index: 1, ...call("b", "private") }] }, "tool_calls")],
      [pending, chunk({}, "tool_calls"), { error: "private" }],
    ]) {
      const events: Payload[] = [];
      await expect(frames(values, events)).rejects.toMatchObject({
        status: 502, message: "模型返回的消息或工具调用不完整，已停止处理。",
      });
      expect(events.every(event => event.type === "message_start")).toBe(true);
    }
  });

  it("工作引擎取消后关闭上游迭代器，不再读取下一个分片", async () => {
    let closed = false;
    async function* source() {
      try {
        yield chunk({ content: "首段" });
        throw new Error("取消后不应继续读取");
      } finally {
        closed = true;
      }
    }
    for await (const frame of adapter.stream(source(), request)) {
      if (frame.startsWith("event: content_block_delta\n")) break;
    }
    expect(closed).toBe(true);
  });
});
