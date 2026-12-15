import { describe, expect, it } from "vitest";
import { GatewayInputError, type Payload } from "./protocol.ts";
import { responsesAdapter as adapter } from "./responses.ts";

const read = { type: "function", name: "read", description: "读取文件", parameters: { type: "object", properties: {} } };
const patch = { type: "custom", name: "patch", format: { type: "grammar", definition: "补丁语法" } };
const request = { model: "selected", input: "检查项目", tools: [read, patch] };
const call = (id: string, name: string, args: string) => ({ type: "function", id, function: { name, arguments: args } });
const result = (message: Payload, finish_reason = "stop") => ({ choices: [{ message, finish_reason }] });
const chunk = (delta: Payload, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const usage = {
  prompt_tokens: 30, prompt_cache_hit_tokens: 4, completion_tokens: 10,
  completion_tokens_details: { reasoning_tokens: 3 },
};

async function* chunks(values: Payload[]) {
  yield* values;
}

async function collect(values: Payload[], received: Payload[] = [], input: Payload = request) {
  for await (const frame of adapter.stream(chunks(values), input)) {
    const [name, data, ...tail] = frame.split("\n");
    expect(tail).toEqual(["", ""]);
    expect(data.startsWith("data: ")).toBe(true);
    const event: Payload = JSON.parse(data.slice(6));
    expect(name).toBe("event: " + event.type);
    expect(event.sequence_number).toBe(received.length);
    received.push(event);
  }
  return received;
}

describe("编程引擎的回复协议", () => {
  it("仅转发会话、模型参数和工具声明，保留开发者指令和结构化输出", () => {
    const schema = { name: "review", schema: { type: "object" }, strict: true };
    expect(adapter.toChat({
      ...request, instructions: "中文", max_output_tokens: 300, stream: true, temperature: 0, top_p: 1,
      input: [{ role: "developer", content: [{ type: "input_text", text: "简洁" }] }, { role: "user", content: "检查" }],
      tool_choice: { type: "function", name: "read" }, parallel_tool_calls: false,
      text: { format: { type: "json_schema", ...schema } }, metadata: "private", store: true, api_key: "private",
    })).toEqual({
      model: "selected", stream: true, max_tokens: 300, temperature: 0, top_p: 1,
      messages: [
        { role: "system", content: "中文" }, { role: "system", content: "简洁" }, { role: "user", content: "检查" },
      ],
      tools: [
        { type: "function", function: { name: "read", description: "读取文件", parameters: read.parameters } },
        { type: "function", function: { name: "patch", parameters: {
          type: "object", additionalProperties: false, required: ["input"],
          properties: { input: { type: "string", description: "补丁语法" } },
        } } },
      ],
      tool_choice: { type: "function", function: { name: "read" } }, parallel_tool_calls: false,
      response_format: { type: "json_schema", json_schema: schema },
    });
  });

  it("思考、文本与并行函数调用在工具返回后恢复为同一条助手消息", () => {
    const patchInput = "第一行\n第二行";
    const calls = [call("read_1", "read", "{}"), call("edit_2", "patch", JSON.stringify({ input: patchInput }))];
    const answer = { reasoning_content: "分析", content: "开始", tool_calls: calls };
    const response = adapter.fromChat({ ...result(answer, "tool_calls"), usage, model: "private" }, request);
    expect(response).toMatchObject({
      object: "response", status: "completed", model: "selected", id: expect.stringMatching(/^resp_/),
      usage: { input_tokens: 30, output_tokens: 10, total_tokens: 40,
        input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 3 } },
      output: [
        { type: "reasoning", summary: [{ type: "summary_text", text: "分析" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "开始" }] },
        { type: "function_call", name: "read", call_id: "read_1", arguments: "{}" },
        { type: "custom_tool_call", name: "patch", call_id: "edit_2", input: patchInput },
      ],
    });
    const input = [
      { role: "user", content: "检查" }, ...(response.output as Payload[]),
      { type: "custom_tool_call_output", call_id: "edit_2", output: "修改完成" },
      { type: "function_call_output", call_id: "read_1", output: [{ type: "input_text", text: "读取完成" }] },
    ];
    expect(adapter.toChat({ ...request, input }).messages).toEqual([
      { role: "user", content: "检查" }, { role: "assistant", ...answer },
      { role: "tool", tool_call_id: "edit_2", content: "修改完成" },
      { role: "tool", tool_call_id: "read_1", content: "读取完成" },
    ]);
  });

  it("区分命名空间相同短名，长名称可逆且冲突会被拒绝", () => {
    const name = "工具组".repeat(30);
    const nested = { type: "namespace", name, tools: [read] };
    const input = { ...request, tools: [read, nested] };
    const tools = adapter.toChat(input).tools as { function: { name: string } }[];
    const key = tools[1].function.name;
    expect(key).toMatch(/^[\w-]{1,64}$/);
    const reply = adapter.fromChat(result({ tool_calls: [call("a", key, "{}")] }, "tool_calls"), input);
    expect(reply.output).toMatchObject([{ type: "function_call", name: "read", namespace: name }]);
    expect(() => adapter.toChat({ ...request, tools: [read, read] })).toThrow(GatewayInputError);
  });

  it("思考正文优先于摘要，原渠道密文及元数据不会混入后续工具历史", () => {
    const input = [
      { role: "user", content: "继续" },
      { type: "reasoning", content: [{ type: "reasoning_text", text: "检查工具" }],
        summary: [{ type: "summary_text", text: "摘要" }], encrypted_content: "private" },
      { type: "function_call", name: "read", call_id: "a", arguments: "{}" },
      { type: "function_call_output", call_id: "a", output: "已读取" },
    ];
    expect(adapter.toChat({ ...request, input }).messages).toEqual([
      { role: "user", content: "继续" },
      { role: "assistant", content: null, reasoning_content: "检查工具", tool_calls: [call("a", "read", "{}")] },
      { role: "tool", tool_call_id: "a", content: "已读取" },
    ]);
  });

  it("工具截图在所有结果后转为内嵌图片，外链及未支持的内容不会静默丢失", () => {
    const screenshot = { type: "input_image", image_url: "data:image/png;base64,QUJD" };
    const input = [
      { type: "function_call", name: "read", arguments: "{}", call_id: "a" },
      { type: "function_call_output", call_id: "a", output: [screenshot] },
    ];
    expect(adapter.toChat({ ...request, input }).messages).toMatchObject([
      { role: "assistant" }, { role: "tool", content: "" }, { role: "user", content: [
        { type: "text" }, { type: "image_url", image_url: { url: screenshot.image_url } },
      ] },
    ]);
    for (const field of [
      { previous_response_id: "old" }, { conversation: "old" }, { input: [{ type: "item_reference", id: "a" }] },
      { input: input.slice(0, 1) }, { input: input.slice(1) }, { input: [...input, input[1]] },
      { input: [{ role: "user", content: [{ ...screenshot, image_url: "https://example.com/private" }] }] },
      { input: [input[0], { ...input[1], type: "custom_tool_call_output" }] },
      { tools: [{ type: "web_search" }] },
    ]) expect(() => adapter.toChat({ ...request, ...field })).toThrow(GatewayInputError);
  });

  it("保留中文流式增量及结束原因后补发的用量", async () => {
    const frames = await collect([
      chunk({ role: "assistant", reasoning_content: "分" }), chunk({ reasoning_content: "析" }),
      chunk({ content: "你" }), chunk({ content: "好" }), chunk({}, "stop"), { choices: [], usage },
    ]);
    expect(frames.slice(0, 2).map(frame => frame.type)).toEqual(["response.created", "response.in_progress"]);
    expect(frames.filter(e => e.type === "response.reasoning_summary_text.delta").map(e => e.delta)).toEqual(["分", "析"]);
    expect(frames.filter(e => e.type === "response.output_text.delta").map(e => e.delta)).toEqual(["你", "好"]);
    const done = frames.filter(e => e.type === "response.output_item.done");
    expect(done).toMatchObject([
      { output_index: 0, item: { summary: [{ text: "分析" }] } },
      { output_index: 1, item: { content: [{ text: "你好" }] } },
    ]);
    expect(frames.at(-1)).toMatchObject({
      type: "response.completed", response: { usage: { total_tokens: 40 }, output: done.map(e => e.item) },
    });
  });

  it("交错分片按编号恢复函数和原始自定义工具输入", async () => {
    const events = await collect([
      chunk({ tool_calls: [{ index: 1, ...call("b", "patch", '{"input":"中') }, { index: 0, ...call("a", "read", "{") }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: "}" } }, { index: 1, function: { arguments: '文"}' } }] }),
      chunk({}, "tool_calls"),
    ]);
    expect(events.filter(e => e.type === "response.function_call_arguments.delta").map(e => e.delta)).toEqual(["{", "}"]);
    expect(events.find(e => e.type === "response.custom_tool_call_input.done")).toMatchObject({ input: "中文" });
    expect(events.at(-1)).toMatchObject({ type: "response.completed", response: { output: [
      { call_id: "a", arguments: "{}" }, { call_id: "b", input: "中文" },
    ] } });
  });

  it("拒答和截断不会下发工具，结束原因会传给引擎", async () => {
    const tool_calls = [call("a", "read", "{")];
    const events = await collect([chunk({ content: "未完成", tool_calls }, "length")]);
    expect(events.at(-1)).toMatchObject({ type: "response.incomplete", response: {
      incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "message", status: "incomplete" }],
    } });
    expect(adapter.fromChat(result({ tool_calls, refusal: "拒绝" }), request).output).toMatchObject([
      { type: "message", content: [{ text: "拒绝" }] },
    ]);
  });

  it("丢失结束帧、异常、重号、越权或非法参数不会发出已完成的工具事件", async () => {
    const valid = call("a", "read", "{}");
    for (const input of [
      [chunk({ tool_calls: [valid] })], [chunk({ tool_calls: [valid] }), { error: { message: "private" } }],
      [chunk({ tool_calls: [valid, valid] }, "tool_calls")],
      [chunk({ tool_calls: [valid, call("b", "undeclared", "{}")] }, "tool_calls")],
      [chunk({ tool_calls: [valid, call("b", "patch", "{}")] }, "tool_calls")],
      [chunk({ tool_calls: [call("a", "read", "private")] }, "tool_calls")],
    ]) {
      const received: Payload[] = [];
      await expect(collect(input, received)).rejects.toMatchObject({ status: 502, message: expect.not.stringContaining("private") });
      expect(received.some(e => e.type === "response.output_item.done" || e.type === "response.completed")).toBe(false);
    }
    const output = result({ tool_calls: [valid] }, "tool_calls");
    expect(() => adapter.fromChat(output, { ...request, tool_choice: "none" })).toThrow(GatewayInputError);
  });

  it("消费方取消会关闭分片迭代器，不再继续生成", async () => {
    let closed = false;
    async function* source() {
      try {
        yield chunk({ content: "第一段" });
        throw new Error("不应继续读取");
      } finally {
        closed = true;
      }
    }
    for await (const frame of adapter.stream(source(), request)) {
      if (frame.startsWith("event: response.output_text.delta")) break;
    }
    expect(closed).toBe(true);
  });
});
