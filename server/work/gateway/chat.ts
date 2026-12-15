import { GatewayInputError, type Payload } from "./protocol.ts";

function record(value: unknown): value is Payload {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function invalid(): never {
  throw new GatewayInputError("模型返回的消息或工具调用不完整，已停止处理。", 502);
}

function value(raw: unknown): string {
  if (raw == null) return "";
  if (typeof raw !== "string") invalid();
  return raw;
}

function count(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : fallback;
}

type Call = { id: string; name: string; fragments: string[] };
type Usage = { input: number; cached: number; output: number; reasoning: number; total: number };

/** 仅在同一请求内合并 Chat Completions 分片。两个引擎对用量、拒答和并行工具使用同一校验。 */
export class ChatReply {
  protected readonly calls = new Map<number, Call>();
  protected finish = "";
  protected refused = false;
  protected counts?: Usage;
  private bytes = 0;

  private collectCalls(raw: unknown, streaming: boolean) {
    if (raw == null) return;
    if (!Array.isArray(raw)) invalid();
    for (const [offset, call] of raw.entries()) {
      if (!record(call) || (call.type != null && call.type !== "function") || !record(call.function)) invalid();
      const index = streaming ? call.index ?? offset : offset;
      if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= 128) invalid();
      const parts: Call = this.calls.get(index) ?? { id: "", name: "", fragments: [] };
      const id = value(call.id);
      if (parts.id && id && parts.id !== id) invalid();
      if (id) parts.id = id;
      const name = value(call.function.name);
      if (name && name !== parts.name) parts.name += name;
      const fragment = value(call.function.arguments);
      this.bytes += Buffer.byteLength(fragment) + Buffer.byteLength(name) + Buffer.byteLength(id);
      if (this.bytes > 8 * 1024 * 1024) invalid();
      if (fragment) parts.fragments.push(fragment);
      this.calls.set(index, parts);
    }
  }

  protected delta(chunk: Payload, streaming: boolean) {
    if (chunk.error || !Array.isArray(chunk.choices)) invalid();
    const usage = chunk.usage;
    if (record(usage)) {
      const input = count(usage.prompt_tokens, this.counts?.input ?? 0);
      const output = count(usage.completion_tokens, this.counts?.output ?? 0);
      const cached = record(usage.prompt_tokens_details) ? usage.prompt_tokens_details.cached_tokens : undefined;
      const reasoning = record(usage.completion_tokens_details) ? usage.completion_tokens_details.reasoning_tokens : undefined;
      this.counts = {
        input, output, total: count(usage.total_tokens, input + output),
        cached: count(cached ?? usage.prompt_cache_hit_tokens, this.counts?.cached ?? 0),
        reasoning: count(reasoning, this.counts?.reasoning ?? 0),
      };
    }
    // 结束原因之后，厂商仍可补发只含累计用量的分片。
    if (!chunk.choices.length && streaming) return;
    const choice = chunk.choices[0];
    if (this.finish || !record(choice) || (choice.index != null && choice.index !== 0)) invalid();
    this.finish = value(choice.finish_reason);
    const message = streaming ? choice.delta : choice.message;
    if (streaming && message == null && this.finish) return;
    if (!record(message) || (message.role != null && message.role !== "assistant") || message.function_call) invalid();
    this.collectCalls(message.tool_calls, streaming);
    const refusal = value(message.refusal);
    if (refusal) this.refused = true;
    const thinking = value(message.reasoning_content ?? message.reasoning);
    const answer = value(message.content) || refusal;
    this.bytes += Buffer.byteLength(thinking) + Buffer.byteLength(answer);
    if (this.bytes > 8 * 1024 * 1024) invalid();
    return { thinking, answer };
  }
}
