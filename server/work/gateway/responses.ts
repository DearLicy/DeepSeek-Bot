import { randomUUID } from "node:crypto";
import { GatewayInputError, type GatewayAdapter, type Payload, wireName } from "./protocol.ts";

function object(value: unknown): Payload | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Payload : undefined;
}

function required(value: unknown): string {
  if (typeof value !== "string" || !value) throw new GatewayInputError("工作引擎缺少必要的消息或工具字段。");
  return value;
}

function invalidReply(): never {
  throw new GatewayInputError("模型未返回完整、有效的回复。", 502);
}

function validCallId(id: unknown): id is string {
  return typeof id === "string" && /^[\w.:-]{1,256}$/.test(id);
}

function records(value: unknown): Payload[] {
  if (!Array.isArray(value)) throw new GatewayInputError("工作引擎消息格式不正确。");
  return value.map(item => {
    const record = object(item);
    if (!record) throw new GatewayInputError("工作引擎消息格式不正确。");
    return record;
  });
}

interface Tool {
  name: string;
  namespace?: string;
  custom: boolean;
  definition: Payload;
}

function toolMap(input: Payload): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  function add(tool: Payload, namespace?: string) {
    const custom = tool.type === "custom";
    if (!custom && tool.type !== "function") {
      throw new GatewayInputError("当前渠道仅支持由工作引擎在本地执行的函数和自定义工具。");
    }
    const name = required(tool.name);
    const key = wireName(name, namespace);
    if (tools.has(key)) throw new GatewayInputError("工作引擎的工具名称重复。");
    const definition: Payload = { name: key };
    if (typeof tool.description === "string") definition.description = tool.description;
    if (custom) {
      const grammar = object(tool.format)?.definition;
      definition.parameters = {
        type: "object", required: ["input"], additionalProperties: false,
        properties: { input: { type: "string", description: typeof grammar === "string" ? grammar : "工具的完整原始输入" } },
      };
    } else {
      definition.parameters = object(tool.parameters) ?? { type: "object", properties: {} };
      if (tool.strict === true) definition.strict = true;
    }
    tools.set(key, { name, namespace, custom, definition });
  }
  for (const tool of records(input.tools ?? [])) {
    if (tool.type === "namespace") {
      for (const nested of records(tool.tools)) add(nested, required(tool.name));
    } else add(tool);
  }
  return tools;
}

function contentOf(value: unknown, images = false): string | Payload[] {
  if (typeof value === "string") return value;
  const parts = records(value).map((part): Payload => {
    if ((part.type === "input_text" || part.type === "output_text" || part.type === "text") && typeof part.text === "string") {
      return { type: "text", text: part.text };
    }
    if (part.type === "input_image" && images && typeof part.image_url === "string" &&
        /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/]+={0,2}$/i.test(part.image_url)) {
      const detail = part.detail === "high" || part.detail === "low" ? part.detail : "auto";
      return { type: "image_url", image_url: { url: part.image_url, detail } };
    }
    throw new GatewayInputError("当前渠道无法转换此消息内容，请使用文字或内嵌图片。");
  });
  return parts.some(p => p.type === "image_url") ? parts : parts.map(p => p.text).join("\n");
}

function messagesOf(input: Payload): Payload[] {
  if (input.previous_response_id != null || input.conversation != null || input.background) {
    throw new GatewayInputError("当前渠道需要完整的会话记录，无法只凭回复编号继续。");
  }
  const messages: Payload[] = [];
  if (input.instructions) messages.push({ role: "system", content: required(input.instructions) });
  const items: Payload[] = typeof input.input === "string" ? [{ role: "user", content: input.input }] : records(input.input);
  let reasoning = "";
  const pending = new Map<string, string>();
  const images: Payload[] = [];
  for (const item of items) {
    const type = item.type ?? "message";
    if (type === "function_call_output" || type === "custom_tool_call_output") {
      const id = required(item.call_id);
      if (pending.get(id) !== type) throw new GatewayInputError("工具结果缺少对应的调用记录。");
      pending.delete(id);
      const output = contentOf(item.output, true);
      if (Array.isArray(output)) {
        // 兼容接口的工具消息只能传文本。并行的结果都就绪后再附上图片。
        images.push({ type: "text", text: `工具 ${id} 返回的图片` });
        for (const part of output) if (part.type === "image_url") images.push(part);
      }
      const content = typeof output === "string" ? output : output.filter(p => p.type === "text").map(p => p.text).join("\n");
      messages.push({ role: "tool", tool_call_id: id, content });
      if (!pending.size && images.length) messages.push({ role: "user", content: images.splice(0) });
      continue;
    }
    if (type === "function_call" || type === "custom_tool_call") {
      const id = required(item.call_id);
      const name = wireName(required(item.name), item.namespace == null ? undefined : required(item.namespace));
      const custom = type === "custom_tool_call";
      const args = custom ? item.input : item.arguments;
      if (typeof args !== "string" || !validCallId(id) || pending.has(id)) throw new GatewayInputError("工具调用参数或编号不正确。");
      const call = { id, type: "function", function: { name, arguments: custom ? JSON.stringify({ input: args }) : args } };
      let assistant = messages.at(-1);
      if (!assistant || assistant.role !== "assistant") {
        if (pending.size) throw new GatewayInputError("并行工具的历史记录不完整。");
        assistant = { role: "assistant", content: null };
        messages.push(assistant);
      }
      if (reasoning) assistant.reasoning_content = reasoning;
      reasoning = "";
      if (Array.isArray(assistant.tool_calls)) assistant.tool_calls.push(call);
      else assistant.tool_calls = [call];
      pending.set(id, type + "_output");
      continue;
    }
    if (pending.size) throw new GatewayInputError("会话记录中缺少工具结果。");
    if (type === "reasoning") {
      const parts = Array.isArray(item.content) && item.content.length ? item.content : item.summary ?? [];
      reasoning += records(parts).map(p => typeof p.text === "string" ? p.text : "").join("");
      continue;
    }
    if (type !== "message") throw new GatewayInputError("当前渠道无法转换此类会话记录。");
    const role = item.role === "developer" ? "system" : item.role;
    if (role !== "assistant" && role !== "system" && role !== "user") {
      throw new GatewayInputError("工作引擎的消息角色不正确。");
    }
    const message: Payload = { role, content: contentOf(item.content, role === "user") };
    if (role === "assistant" && reasoning) message.reasoning_content = reasoning;
    reasoning = "";
    messages.push(message);
  }
  if (pending.size || reasoning || !items.length) throw new GatewayInputError("会话记录不完整。");
  return messages;
}

function toChat(input: Payload): Payload {
  const chat: Payload = { model: input.model, messages: messagesOf(input), stream: input.stream === true };
  for (const key of ["temperature", "top_p", "parallel_tool_calls"]) {
    if (input[key] != null) chat[key] = input[key];
  }
  if (input.max_output_tokens != null) chat.max_tokens = input.max_output_tokens;
  const format = object(object(input.text)?.format);
  if (format && format.type !== "text") {
    const { type, ...schema } = format;
    if (type === "json_schema") chat.response_format = { type, json_schema: schema };
    else if (type === "json_object") chat.response_format = { type };
    else throw new GatewayInputError("当前渠道不支持此回复格式。");
  }
  const tools = toolMap(input);
  if (tools.size) chat.tools = Array.from(tools.values(), t => ({ type: "function", function: t.definition }));
  const choice = input.tool_choice;
  if (choice === "none" || choice === "auto" || choice === "required") {
    if (tools.size) chat.tool_choice = choice;
    else if (choice === "required") throw new GatewayInputError("请求没有可用的工具。");
  } else if (choice != null) {
    const forced = object(choice);
    if (!forced || (forced.type !== "function" && forced.type !== "custom")) {
      throw new GatewayInputError("当前渠道不支持此工具选择方式。");
    }
    const name = wireName(required(forced.name), forced.namespace == null ? undefined : required(forced.namespace));
    if (tools.get(name)?.custom !== (forced.type === "custom")) throw new GatewayInputError("未找到指定的工具。");
    chat.tool_choice = { type: "function", function: { name } };
  }
  return chat;
}

function id(prefix: string): string {
  return prefix + "_" + randomUUID().replaceAll("-", "");
}

function value(raw: unknown): string {
  if (raw == null) return "";
  if (typeof raw !== "string") invalidReply();
  return raw;
}

function count(raw: unknown, previous = 0): number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : previous;
}

interface Call {
  id: string;
  name: string;
  fragments: string[];
}

type Kind = "reasoning" | "message";

function textPart(kind: Kind, text: string): Payload {
  return kind === "reasoning" ? { type: "summary_text", text } : { type: "output_text", annotations: [], text, logprobs: [] };
}

// 本对象只属于一个请求。流式和非流式共用同一份完成状态，工具分片不会跨请求或跨编号拼接。
class Reply {
  private readonly request: Payload;
  private readonly responseId = id("resp");
  private readonly created = Math.floor(Date.now() / 1000);
  private readonly streaming: boolean;
  private readonly output: Payload[] = [];
  private readonly calls = new Map<number, Call>();
  private active?: { kind: Kind; item: Payload; text: string };
  private finish = "";
  private refused = false;
  private usage: Payload | null = null;
  private bytes = 0;
  private sequence = 0;
  private frames: string[] = [];

  constructor(request: Payload, streaming: boolean) {
    this.request = request;
    this.streaming = streaming;
    const response = this.envelope("in_progress");
    this.emit("response.created", { response });
    this.emit("response.in_progress", { response });
  }

  drain(): string[] {
    const frames = this.frames;
    this.frames = [];
    return frames;
  }

  private emit(type: string, fields: Payload) {
    if (!this.streaming) return;
    this.frames.push("event: " + type + "\ndata: " + JSON.stringify({ type, sequence_number: this.sequence++, ...fields }) + "\n\n");
  }

  private envelope(status: string): Payload {
    return {
      id: this.responseId, object: "response", created_at: this.created, model: this.request.model,
      status, error: null, output: this.output, usage: this.usage, store: false,
      incomplete_details: status !== "incomplete" ? null : {
        reason: this.finish === "length" ? "max_output_tokens" : "content_filter",
      },
    };
  }

  private text(kind: Kind, delta: string) {
    if (!delta) return;
    const reasoning = kind === "reasoning";
    if (this.active?.kind !== kind) {
      this.closeText();
      const item = reasoning
        ? { id: id("rs"), type: kind, summary: [] }
        : { id: id("msg"), type: kind, content: [], role: "assistant", status: "in_progress" };
      this.active = { kind, item, text: "" };
      const output_index = this.output.length;
      this.emit("response.output_item.added", { output_index, item });
      const fields = { output_index, item_id: item.id, part: textPart(kind, "") };
      if (reasoning) this.emit("response.reasoning_summary_part.added", { ...fields, summary_index: 0 });
      else this.emit("response.content_part.added", { ...fields, content_index: 0 });
    }
    this.active.text += delta;
    const fields = { output_index: this.output.length, item_id: this.active.item.id, delta };
    if (reasoning) this.emit("response.reasoning_summary_text.delta", { ...fields, summary_index: 0 });
    else this.emit("response.output_text.delta", { ...fields, content_index: 0, logprobs: [] });
  }

  private closeText(incomplete = false) {
    if (!this.active) return;
    const { item, kind, text } = this.active;
    const output_index = this.output.length;
    const part = textPart(kind, text);
    const fields = { output_index, item_id: item.id };
    if (kind === "reasoning") {
      item.summary = [part];
      this.emit("response.reasoning_summary_text.done", { ...fields, summary_index: 0, text });
      this.emit("response.reasoning_summary_part.done", { ...fields, summary_index: 0, part });
    } else {
      item.content = [part];
      item.status = incomplete ? "incomplete" : "completed";
      this.emit("response.output_text.done", { ...fields, content_index: 0, text, logprobs: [] });
      this.emit("response.content_part.done", { ...fields, content_index: 0, part });
    }
    this.output.push(item);
    this.emit("response.output_item.done", { output_index, item });
    this.active = undefined;
  }

  private collectCalls(raw: unknown) {
    if (raw == null) return;
    if (!Array.isArray(raw)) invalidReply();
    for (const [offset, item] of raw.entries()) {
      const call = object(item);
      const fn = object(call?.function);
      if (!call || !fn || (call.type != null && call.type !== "function")) invalidReply();
      const index = this.streaming ? call.index ?? offset : offset;
      if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= 128) invalidReply();
      const parts: Call = this.calls.get(index) ?? { id: "", name: "", fragments: [] };
      const callId = value(call.id);
      if (parts.id && callId && parts.id !== callId) invalidReply();
      if (callId) parts.id = callId;
      const name = value(fn.name);
      if (name && name !== parts.name) parts.name += name;
      const fragment = value(fn.arguments);
      if (fragment) parts.fragments.push(fragment);
      this.bytes += Buffer.byteLength(fragment + name + callId);
      this.calls.set(index, parts);
    }
  }

  read(chunk: Payload) {
    if (chunk.error || !Array.isArray(chunk.choices)) invalidReply();
    const usage = object(chunk.usage);
    if (usage) {
      const input = count(usage.prompt_tokens, count(this.usage?.input_tokens));
      const output = count(usage.completion_tokens, count(this.usage?.output_tokens));
      const cached = object(usage.prompt_tokens_details)?.cached_tokens ?? usage.prompt_cache_hit_tokens;
      const reasoning = object(usage.completion_tokens_details)?.reasoning_tokens;
      this.usage = {
        input_tokens: input, output_tokens: output, total_tokens: count(usage.total_tokens, input + output),
        input_tokens_details: { cached_tokens: count(cached, count(object(this.usage?.input_tokens_details)?.cached_tokens)) },
        output_tokens_details: { reasoning_tokens: count(reasoning, count(object(this.usage?.output_tokens_details)?.reasoning_tokens)) },
      };
    }
    // 部分兼容服务在结束原因后另发一个仅含累计用量的分片。
    if (!chunk.choices.length && this.streaming) return;
    const choice = object(chunk.choices[0]);
    if (this.finish || !choice || (choice.index != null && choice.index !== 0)) invalidReply();
    this.finish = value(choice.finish_reason);
    const raw = this.streaming ? choice.delta : choice.message;
    if (raw == null && this.streaming && this.finish) return;
    const message = object(raw);
    if (!message || (message.role != null && message.role !== "assistant") || message.function_call) invalidReply();
    this.collectCalls(message.tool_calls);
    const refusal = value(message.refusal);
    if (refusal) this.refused = true;
    const thinking = value(message.reasoning_content ?? message.reasoning);
    const answer = value(message.content) || refusal;
    this.bytes += Buffer.byteLength(thinking) + Buffer.byteLength(answer);
    if (this.bytes > 8 * 1024 * 1024) invalidReply();
    this.text("reasoning", thinking);
    this.text("message", answer);
  }

  private finishCalls() {
    const tools = toolMap(this.request);
    const ids = new Set<string>();
    const choice = object(this.request.tool_choice);
    const selected = choice && wireName(required(choice.name), choice.namespace == null ? undefined : required(choice.namespace));
    if (this.request.tool_choice === "none" || (this.request.parallel_tool_calls === false && this.calls.size > 1)) invalidReply();
    for (let i = 0; i < this.calls.size; i++) {
      const call = this.calls.get(i);
      if (!call || !validCallId(call.id) || ids.has(call.id)) invalidReply();
      ids.add(call.id);
      const tool = tools.get(call.name);
      if (!tool || (selected && selected !== call.name)) invalidReply();
      const args = call.fragments.join("");
      let parsed: Payload | undefined;
      try { parsed = object(JSON.parse(args)); } catch { invalidReply(); }
      if (!parsed || (tool.custom && typeof parsed.input !== "string")) invalidReply();

      const key = tool.custom ? "input" : "arguments";
      const data = tool.custom ? parsed.input as string : args;
      const type = tool.custom ? "custom_tool_call" : "function_call";
      const item: Payload = {
        type, id: id(tool.custom ? "ctc" : "fc"), name: tool.name, call_id: call.id,
        ...(tool.namespace ? { namespace: tool.namespace } : {}), [key]: "", status: "in_progress",
      };
      const output_index = this.output.length;
      const fields = { output_index, item_id: item.id };
      const event = "response." + type + "_" + key;
      this.emit("response.output_item.added", { output_index, item });
      for (const delta of tool.custom ? [data] : call.fragments) this.emit(event + ".delta", { ...fields, delta });
      item[key] = data;
      item.status = "completed";
      this.emit(event + ".done", { ...fields, [key]: data, name: tool.name });
      this.emit("response.output_item.done", { output_index, item });
      this.output.push(item);
    }
  }

  complete(): Payload {
    if (!["stop", "tool_calls", "length", "content_filter"].includes(this.finish)) invalidReply();
    const incomplete = this.finish === "length" || this.finish === "content_filter";
    this.closeText(incomplete);
    // 校验整批工具、结束原因及最后的用量分片之后再交给引擎，断流和截断均不下发调用。
    if (!incomplete && !this.refused) {
      if (this.finish === "tool_calls" && !this.calls.size) invalidReply();
      if (this.calls.size) this.finishCalls();
    }
    if (!incomplete && !this.output.length) invalidReply();
    const status = incomplete ? "incomplete" : "completed";
    const response = this.envelope(status);
    this.emit("response." + status, { response });
    return response;
  }
}

function fromChat(output: Payload, request: Payload): Payload {
  const reply = new Reply(request, false);
  reply.read(output);
  return reply.complete();
}

async function* stream(chunks: AsyncIterable<Payload>, request: Payload): AsyncGenerator<string> {
  const reply = new Reply(request, true);
  for await (const chunk of chunks) {
    reply.read(chunk);
    yield* reply.drain();
  }
  reply.complete();
  yield* reply.drain();
}

export const responsesAdapter: GatewayAdapter = { toChat, fromChat, stream };
