import { randomUUID } from "node:crypto";
import { GatewayInputError, wireName, type GatewayAdapter, type Payload } from "./protocol.ts";

function record(value: unknown): value is Payload {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[\w.-]{1,256}$/.test(value);
}

function validName(value: unknown): value is string {
  return typeof value === "string" && /^[\p{L}\p{N}_.-]{1,256}$/u.test(value);
}

function invalid(): never {
  throw new GatewayInputError("消息、工具声明或工具结果格式不完整。");
}

function upstream(): never {
  throw new GatewayInputError("模型返回的消息或工具调用不完整，已停止处理。", 502);
}

function blocks(value: unknown): Payload[] {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (!Array.isArray(value) || !value.every(record)) invalid();
  return value;
}

function text(block: Payload): string {
  if (block.type !== "text" || typeof block.text !== "string") {
    throw new GatewayInputError("当前兼容渠道不支持此消息内容。");
  }
  return block.text;
}

function image(source: unknown): Payload {
  if (!record(source) || source.type !== "base64" || typeof source.media_type !== "string" ||
      !/^image\/(png|jpeg|webp|gif)$/.test(source.media_type) ||
      typeof source.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(source.data)) {
    throw new GatewayInputError("当前兼容渠道只支持内嵌图片。");
  }
  return { type: "image_url", image_url: { url: "data:" + source.media_type + ";base64," + source.data } };
}

function history(request: Payload): Payload[] {
  if (!Array.isArray(request.messages) || !request.messages.length) invalid();
  const messages: Payload[] = [];
  if (request.system != null) {
    const system = blocks(request.system).map(text).join("\n\n");
    if (system) messages.push({ role: "system", content: system });
  }
  const pending = new Set<string>();
  for (const turn of request.messages) {
    if (!record(turn) || (turn.role !== "assistant" && turn.role !== "user")) invalid();
    const parts = blocks(turn.content);
    if (!parts.length) invalid();
    if (turn.role === "assistant") {
      if (pending.size) invalid();
      const calls: Payload[] = [];
      const lines: string[] = [];
      for (const part of parts) {
        // 兼容渠道不接收其他渠道的思考历史、密文和签名。
        if (part.type === "thinking" || part.type === "redacted_thinking") continue;
        if (part.type !== "tool_use") {
          lines.push(text(part));
          continue;
        }
        if (!validId(part.id) || pending.has(part.id) || !validName(part.name) || !record(part.input)) invalid();
        pending.add(part.id);
        calls.push({
          id: part.id, type: "function",
          function: { name: wireName(part.name), arguments: JSON.stringify(part.input) },
        });
      }
      if (calls.length) messages.push({ role: "assistant", content: lines.join("\n") || null, tool_calls: calls });
      else if (lines.length) messages.push({ role: "assistant", content: lines.join("\n") });
      continue;
    }

    const user: Payload[] = [];
    for (const part of parts) {
      if (part.type === "tool_result") {
        if (!validId(part.tool_use_id) || !pending.delete(part.tool_use_id)) invalid();
        const lines: string[] = [];
        if (part.is_error === true) lines.push("工具执行失败");
        for (const result of blocks(part.content ?? [])) {
          // 工具消息只收文本。截屏随紧接着的用户消息提交，避免重复调用工具。
          if (result.type === "image") {
            user.push({ type: "text", text: "工具结果图片 " + part.tool_use_id }, image(result.source));
          } else if (result.type === "tool_reference" && validName(result.tool_name)) {
            lines.push(wireName(result.tool_name));
          } else lines.push(text(result));
        }
        messages.push({ role: "tool", tool_call_id: part.tool_use_id, content: lines.join("\n") });
      } else {
        user.push(part.type === "image" ? image(part.source) : { type: "text", text: text(part) });
      }
    }
    if (user.length) {
      if (pending.size) invalid();
      const content = user.some(part => part.type === "image_url") ? user : user.map(text).join("\n");
      messages.push({ role: "user", content });
    }
  }
  if (pending.size || !messages.some(message => message.role !== "system")) invalid();
  return messages;
}

function toolMap(input: Payload) {
  const tools = new Map<string, { original: string; definition: Payload }>();
  if (input.tools == null) return tools;
  if (!Array.isArray(input.tools)) invalid();
  for (const tool of input.tools) {
    if (!record(tool) || (tool.type != null && tool.type !== "custom") || !record(tool.input_schema)) {
      throw new GatewayInputError("当前兼容渠道仅支持工作引擎提供的函数工具。");
    }
    if (!validName(tool.name)) invalid();
    const name = wireName(tool.name);
    if (tools.has(name)) invalid();
    const definition: Payload = { name, parameters: tool.input_schema };
    if (typeof tool.description === "string") definition.description = tool.description;
    if (tool.strict === true) definition.strict = true;
    tools.set(name, { original: tool.name, definition });
  }
  return tools;
}

function toChat(input: Payload): Payload {
  const body: Payload = { model: input.model, messages: history(input), stream: input.stream === true };
  if (body.stream) body.stream_options = { include_usage: true };
  for (const key of ["max_tokens", "temperature", "top_p"]) {
    if (input[key] != null) {
      if (!Number.isFinite(input[key])) invalid();
      body[key] = input[key];
    }
  }
  if (input.stop_sequences != null) {
    if (!Array.isArray(input.stop_sequences) || !input.stop_sequences.every(value => typeof value === "string")) invalid();
    if (input.stop_sequences.length) body.stop = input.stop_sequences;
  }
  const config: Payload = record(input.output_config) ? input.output_config : {};
  if (!record(input.thinking) || input.thinking.type !== "disabled") {
    const effort = config.effort;
    if (effort === "low" || effort === "medium" || effort === "high") body.reasoning_effort = effort;
    if (effort === "xhigh" || effort === "max") body.reasoning_effort = "high";
  }
  const format = config.format ?? input.output_format;
  if (format != null) {
    if (!record(format) || format.type !== "json_schema" || !record(format.schema)) {
      throw new GatewayInputError("当前兼容渠道只支持用 JSON 架构约束输出。");
    }
    body.response_format = {
      type: "json_schema", json_schema: { name: "result", schema: format.schema, strict: true },
    };
  }

  const tools = toolMap(input);
  if (tools.size) body.tools = [...tools.values()].map(tool => ({ type: "function", function: tool.definition }));
  const choice = input.tool_choice;
  if (choice != null) {
    if (!record(choice)) invalid();
    if (choice.type === "tool" && validName(choice.name)) {
      const name = wireName(choice.name);
      if (tools.get(name)?.original !== choice.name) invalid();
      body.tool_choice = { type: "function", function: { name } };
    } else if (choice.type === "any" && tools.size) body.tool_choice = "required";
    else if (choice.type === "auto" || choice.type === "none") {
      if (tools.size) body.tool_choice = choice.type;
    } else invalid();
    if (tools.size && choice.disable_parallel_tool_use === true) body.parallel_tool_calls = false;
  }
  return body;
}

function value(source: unknown): string {
  if (source == null) return "";
  if (typeof source !== "string") upstream();
  return source;
}

function tokens(raw: unknown, fallback = 0): number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : fallback;
}

type Tool = { id: string; name: string; fragments: string[] };
type Part = { type: "text" | "thinking"; content: string };

// 同一验证逻辑处理普通消息、流式分片以及 finish_reason 之后补发的累计用量。
class Reply {
  private calls = new Map<number, Tool>();
  private finish = "";
  private refused = false;
  private prompt = 0;
  private cached = 0;
  private output = 0;
  private bytes = 0;

  read(chunk: Payload, stream: boolean): Part[] {
    if (chunk.error || !Array.isArray(chunk.choices)) upstream();
    const usage = chunk.usage;
    if (record(usage)) {
      this.prompt = tokens(usage.prompt_tokens, this.prompt);
      const details = usage.prompt_tokens_details;
      const cached = record(details) ? details.cached_tokens : undefined;
      this.cached = tokens(cached ?? usage.prompt_cache_hit_tokens, this.cached);
      this.output = tokens(usage.completion_tokens, this.output);
    }
    if (!chunk.choices.length && stream) return [];
    const choice = chunk.choices[0];
    if (this.finish || !record(choice) || (choice.index != null && choice.index !== 0)) upstream();
    this.finish = value(choice.finish_reason);
    const message = stream ? choice.delta : choice.message;
    if (stream && message == null && this.finish) return [];
    if (!record(message) || (message.role && message.role !== "assistant") || message.function_call) upstream();
    if (message.tool_calls != null) {
      if (!Array.isArray(message.tool_calls)) upstream();
      for (const [offset, call] of message.tool_calls.entries()) {
        if (!record(call) || (call.type != null && call.type !== "function") || !record(call.function)) upstream();
        const index = stream ? call.index ?? offset : offset;
        if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= 128) upstream();
        const tool: Tool = this.calls.get(index) ?? { id: "", name: "", fragments: [] };
        const id = value(call.id);
        if (id && tool.id && id !== tool.id) upstream();
        if (id) tool.id = id;
        const name = value(call.function.name);
        if (name && name !== tool.name) tool.name += name;
        const fragment = value(call.function.arguments);
        this.bytes += Buffer.byteLength(fragment) + Buffer.byteLength(name) + Buffer.byteLength(id);
        if (this.bytes > 8 * 1024 * 1024) upstream();
        if (fragment) tool.fragments.push(fragment);
        this.calls.set(index, tool);
      }
    }
    const refusal = value(message.refusal);
    if (refusal) this.refused = true;
    const parts: Part[] = [];
    const reasoning = value(message.reasoning_content ?? message.reasoning);
    const answer = value(message.content) || refusal;
    if (reasoning) parts.push({ type: "thinking", content: reasoning });
    if (answer) parts.push({ type: "text", content: answer });
    return parts;
  }

  usage() {
    const cached = Math.min(this.prompt, this.cached);
    return { input_tokens: this.prompt - cached, cache_read_input_tokens: cached, output_tokens: this.output };
  }

  complete(request: Payload) {
    const calls: { block: Payload; fragments: string[] }[] = [];
    if (!["stop", "length", "tool_calls", "content_filter"].includes(this.finish)) upstream();
    const refusal = this.refused || this.finish === "content_filter";
    if (refusal || this.finish === "length") return { stop: refusal ? "refusal" : "max_tokens", calls };
    const choice: Payload = record(request.tool_choice) ? request.tool_choice : {};
    if (!this.calls.size) {
      if (this.finish === "tool_calls" || choice.type === "any" || choice.type === "tool") upstream();
      return { stop: "end_turn", calls };
    }
    const ids = new Set<string>();
    const tools = toolMap(request);
    if (choice.disable_parallel_tool_use === true && this.calls.size > 1) upstream();
    // 工具分片可交错到达。整批校验通过后才交给引擎，断流、拒答或截断时不执行任何工具。
    for (let i = 0; i < this.calls.size; i++) {
      const tool = this.calls.get(i);
      if (!tool || !validId(tool.id) || ids.has(tool.id)) upstream();
      const name = tools.get(tool.name)?.original;
      if (!name || choice.type === "none" || (choice.type === "tool" && choice.name !== name)) upstream();
      ids.add(tool.id);
      let input: unknown;
      try {
        input = JSON.parse(tool.fragments.join(""));
      } catch {
        upstream();
      }
      if (!record(input)) upstream();
      const block = { type: "tool_use", id: tool.id, name, input };
      calls.push({ block, fragments: tool.fragments });
    }
    return { stop: "tool_use", calls };
  }
}

function envelope(request: Payload, reply: Reply) {
  return {
    id: "msg_" + randomUUID().replaceAll("-", ""), type: "message", role: "assistant",
    model: request.model, content: [], stop_reason: null, stop_sequence: null, usage: reply.usage(),
  };
}

function block(type: Part["type"], content: string): Payload {
  return type === "text" ? { type, text: content } : { type, thinking: content, signature: "" };
}

function fromChat(output: Payload, request: Payload): Payload {
  const reply = new Reply();
  const content = reply.read(output, false).map(part => block(part.type, part.content));
  const { calls, stop } = reply.complete(request);
  for (const call of calls) content.push(call.block);
  return { ...envelope(request, reply), content, stop_reason: stop };
}

function frame(type: string, fields: Payload = {}): string {
  return "event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n";
}

async function* stream(chunks: AsyncIterable<Payload>, request: Payload): AsyncGenerator<string> {
  const reply = new Reply();
  let index = 0;
  let active: Part["type"] | undefined;
  let started = false;
  for await (const chunk of chunks) {
    const parts = reply.read(chunk, true);
    if (!started) {
      yield frame("message_start", { message: envelope(request, reply) });
      started = true;
    }
    for (const part of parts) {
      if (active !== part.type) {
        if (active) yield frame("content_block_stop", { index: index++ });
        active = part.type;
        yield frame("content_block_start", { index, content_block: block(active, "") });
      }
      yield frame("content_block_delta", { index, delta: { type: part.type + "_delta", [part.type]: part.content } });
    }
  }
  const { calls, stop } = reply.complete(request);
  if (active) yield frame("content_block_stop", { index: index++ });
  for (const call of calls) {
    yield frame("content_block_start", { index, content_block: { ...call.block, input: {} } });
    for (const fragment of call.fragments) {
      yield frame("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: fragment } });
    }
    yield frame("content_block_stop", { index: index++ });
  }
  yield frame("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: reply.usage() });
  yield frame("message_stop");
}

export const messagesAdapter: GatewayAdapter = { toChat, fromChat, stream };
