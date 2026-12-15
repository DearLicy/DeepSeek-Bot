// Protocol references: https://api-docs.deepseek.com/zh-cn/api/create-message/ and
// deepseek-ai/chat-demo v0.1.4 (MIT, Copyright 2026 DeepSeek, see stream.ts).
import { DeepSeekMessageError, readDeepSeekFrames } from "./stream.ts";
import { TeamReplay, teamTools, type TeamHandler } from "./team.ts";

export { DeepSeekMessageError };
export interface DeepSeekInput {
  key: string;
  model: string;
  system?: string;
  messages: Array<{ role: "assistant" | "user"; content: string | Array<Record<string, unknown>> }>;
  thinking?: boolean;
  effort?: string;
  search?: boolean;
  readUrls?: boolean;
  team?: TeamHandler;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}

interface Usage {
  uncachedInputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

interface Citation {
  type: "citation";
  index: number;
  url: string;
  title: string;
}

export type DeepSeekEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | Citation
  | { type: "search"; name: string; input: unknown; id?: string }
  | { type: "search_result"; id: string; ok: boolean }
  | ({ type: "done"; stop: string; inputTokens: number; contextTokens?: number } & Usage);

const MESSAGES = "https://api.deepseek.com/anthropic/v1/messages";
const IDLE_MS = 120_000;
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function request(input: DeepSeekInput, key: string, signal: AbortSignal): RequestInit {
  const tools = [];
  if (input.readUrls !== false) tools.push({ type: "deepseek_read_url", name: "deepseek_read_url" });
  if (input.search) tools.push({ type: "deepseek_web_search", name: "deepseek_web_search" });
  if (input.team) tools.push(...teamTools);
  const messages = input.messages.map(({ role, content }) => ({ role, content }));
  const files = messages.some(({ content }) => Array.isArray(content) &&
    content.some((block) => (block.type === "image" || block.type === "document") && object(block.source).type === "file"));
  return {
    method: "POST", credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer", signal,
    headers: {
      "x-api-key": key, "Content-Type": "application/json", Accept: "text/event-stream",
      ...(files ? { "anthropic-beta": "files-api-2025-04-14" } : {}),
    },
    body: JSON.stringify({
      model: input.model, system: input.system, messages, stream: true, tools,
      safety_check: { level: "high" }, thinking: { type: input.thinking ? "enabled" : "disabled" },
      ...(input.thinking && input.effort && input.effort !== "none" ? { output_config: { effort: input.effort } } : {}),
    }),
  };
}

function parseFrame(event: string, data: string) {
  if (event === "error") throw new DeepSeekMessageError("stream");
  let frame: Record<string, unknown>;
  try {
    frame = object(JSON.parse(data));
  } catch {
    throw new DeepSeekMessageError("protocol");
  }
  if (frame.type === "error" || frame.error) throw new DeepSeekMessageError("stream");
  if (typeof frame.type !== "string") throw new DeepSeekMessageError("protocol");
  return frame;
}

function updateUsage(usage: Usage, value: unknown) {
  const raw = object(value);
  const count = (n: unknown, previous: number) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : previous;
  usage.uncachedInputTokens = count(raw.input_tokens, usage.uncachedInputTokens);
  usage.cacheCreationTokens = count(raw.cache_creation_input_tokens, usage.cacheCreationTokens);
  usage.cacheReadTokens = count(raw.cache_read_input_tokens, usage.cacheReadTokens);
  usage.outputTokens = count(raw.output_tokens, usage.outputTokens);
}

function link(raw: unknown, key: string) {
  if (typeof raw !== "string" || raw.length > 8192 || /[\p{Cc}\p{Cf}]/u.test(raw) || raw.includes(key)) return;
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
    return url;
  } catch {
    return;
  }
}

function searchEvent(block: Record<string, unknown>, key: string): Extract<DeepSeekEvent, { type: "search" }> | undefined {
  const { name } = block;
  if (name !== "deepseek_web_search" && name !== "deepseek_read_url") return;
  const { action, queries, url, pattern } = object(block.input);
  if (action === "search" && Array.isArray(queries) && queries.every((q) => typeof q === "string" && !q.includes(key))) {
    return { type: "search", name, input: { action, queries } };
  }
  const address = link(url, key);
  if (!address) return;
  if (action === "open_page" || action === "read_link") return { type: "search", name, input: { action, url: address.href } };
  if (action === "find_in_page" && typeof pattern === "string" && !pattern.includes(key)) {
    return { type: "search", name, input: { action, url: address.href, pattern } };
  }
}

function toolResult(content: Record<string, unknown>): boolean {
  if (content.type === "web_fetch_tool_result") return object(content.content).type === "web_fetch_result";
  return Array.isArray(content.content) && content.content.every((item) => object(item).type === "web_search_result");
}

interface Block {
  type: "text" | "thinking";
  pending: string;
  sources: Map<string, string>;
}

function cite(block: Block, value: unknown, key: string) {
  const citation = object(value);
  if (citation.type !== "web_search_result_location") return;
  const url = link(citation.url, key);
  if (!url) return;
  const title = typeof citation.title === "string" && !citation.title.includes(key)
    ? citation.title.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 512) : "";
  block.sources.set(url.href, title || block.sources.get(url.href) || url.hostname);
}

// Hold block-ending whitespace until we know where citations belong. Withhold a possible
// echoed credential prefix, too, even when a service splits it across several deltas.
function append(block: Block, text: string, key: string) {
  const next = (block.pending + text).replaceAll(key, "[REDACTED]");
  let end = next.length;
  for (let n = Math.min(next.length, key.length - 1); n > 0; n--) {
    if (next.endsWith(key.slice(0, n))) { end -= n; break; }
  }
  const visible = block.type === "text" ? next.slice(0, end).trimEnd() : next.slice(0, end);
  block.pending = next.slice(visible.length);
  return visible;
}

function* finish(block: Block, sources: Map<string, Citation>): Generator<DeepSeekEvent> {
  const marks: string[] = [];
  for (const [url, title] of block.sources) {
    let citation = sources.get(url);
    if (!citation) {
      citation = { type: "citation", index: sources.size + 1, url, title };
      sources.set(url, citation);
      yield citation;
    }
    const href = url.replaceAll("(", "%28").replaceAll(")", "%29");
    marks.push(`[${citation.index}](${href})`);
  }
  const tail = block.pending.trimEnd();
  const text = tail + marks.join("") + block.pending.slice(tail.length);
  if (text) yield { type: block.type, text };
}

async function* streamMessage(input: DeepSeekInput, sources: Map<string, Citation>, replay?: TeamReplay): AsyncGenerator<DeepSeekEvent> {
  const key = input.key.trim();
  if (!/^[!-~]+$/.test(key) || key.length > 512) throw new DeepSeekMessageError("http", 401);
  const deadline = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, deadline.signal]) : deadline.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const activity = () => {
    clearTimeout(timer);
    timer = setTimeout(() => deadline.abort(), IDLE_MS);
  };
  const fetcher = input.fetcher ?? fetch;
  const usage: Usage = { uncachedInputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
  const blocks = new Map<number, Block>();
  const searches = new Map<string, "pending" | "settled">();
  let stop = "end_turn";
  let connected = false;
  let complete = false;
  try {
    signal.throwIfAborted();
    activity();
    const response = await fetcher(MESSAGES, request(input, key, signal));
    const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (!response.ok || response.redirected || signal.aborted || mime !== "text/event-stream" || !response.body) {
      void response.body?.cancel().catch(() => {});
      if (!response.ok) throw new DeepSeekMessageError("http", response.status);
      throw new DeepSeekMessageError("protocol");
    }
    connected = true;
    for await (const { event, data } of readDeepSeekFrames(response.body, signal, activity)) {
      const frame = parseFrame(event, data);
      const delta = object(frame.delta);
      if (frame.type === "message_start") {
        updateUsage(usage, object(frame.message).usage);
      } else if (frame.type === "message_delta") {
        if (delta.stop_reason === "refusal") throw new DeepSeekMessageError("refusal");
        if (typeof delta.stop_reason === "string") {
          if (!["end_turn", "max_tokens", "stop_sequence", "tool_use"].includes(delta.stop_reason)) {
            throw new DeepSeekMessageError("protocol");
          }
          stop = delta.stop_reason;
        }
        updateUsage(usage, frame.usage);
      } else if (frame.type === "message_stop") {
        complete = true;
        break;
      } else if (typeof frame.index === "number" && Number.isSafeInteger(frame.index) && frame.index >= 0) {
        const index = frame.index;
        replay?.read(index, String(frame.type), object(frame.content_block), delta);
        if (frame.type === "content_block_start") {
          const content = object(frame.content_block);
          if (content.type === "tool_use" && !replay) throw new DeepSeekMessageError("protocol");
          if (content.type === "server_tool_use") {
            const search = searchEvent(content, key);
            if (!search) continue;
            const id = content.id;
            if (typeof id === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(id) && !id.includes(key)) {
              if (searches.has(id)) continue;
              searches.set(id, "pending");
              search.id = id;
            }
            yield search;
          } else if (content.type === "web_search_tool_result" || content.type === "web_fetch_tool_result") {
            const id = content.tool_use_id;
            if (typeof id === "string" && searches.get(id) === "pending") {
              searches.set(id, "settled");
              yield { type: "search_result", id, ok: toolResult(content) };
            }
          } else if (content.type === "text" || content.type === "thinking") {
            const block: Block = { type: content.type, pending: "", sources: new Map() };
            blocks.set(index, block);
            if (block.type === "text" && Array.isArray(content.citations)) {
              for (const source of content.citations) cite(block, source, key);
            }
            const initial = content[block.type];
            if (typeof initial === "string") {
              const text = append(block, initial, key);
              if (text) yield { type: block.type, text };
            }
          }
        } else {
          const block = blocks.get(index);
          if (!block) continue;
          if (frame.type === "content_block_stop") {
            for (const part of finish(block, sources)) {
              signal.throwIfAborted();
              yield part;
            }
            blocks.delete(index);
          } else if (frame.type === "content_block_delta") {
            const part = delta[block.type];
            if (block.type === "text" && delta.type === "citations_delta") cite(block, delta.citation, key);
            if (delta.type === block.type + "_delta" && typeof part === "string") {
              const text = append(block, part, key);
              if (text) yield { type: block.type, text };
            }
          }
        }
      }
    }
    signal.throwIfAborted();
    if (!complete) throw new DeepSeekMessageError("interrupted");
    if (blocks.size) throw new DeepSeekMessageError("protocol");
  } catch (error) {
    if (input.signal?.aborted) throw new DOMException("DeepSeek request cancelled", "AbortError");
    if (deadline.signal.aborted) throw new DeepSeekMessageError("timeout");
    if (error instanceof DeepSeekMessageError) throw error;
    throw new DeepSeekMessageError(connected ? "interrupted" : "network");
  } finally {
    clearTimeout(timer);
  }
  const inputTokens = usage.uncachedInputTokens + usage.cacheCreationTokens + usage.cacheReadTokens;
  yield { type: "done", stop, inputTokens, ...usage };
}

/** 工具结果紧跟相应的助手消息。各次请求复用本轮附件，累计用量，最终只发出一次完成事件。 */
export async function* streamDeepSeek(input: DeepSeekInput): AsyncGenerator<DeepSeekEvent> {
  const sources = new Map<string, Citation>();
  if (!input.team) return yield* streamMessage(input, sources);
  const messages = [...input.messages];
  const seen = new Set<string>();
  const total = { uncachedInputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, outputTokens: 0, inputTokens: 0 };
  // 沿用原生单条消息最多点选 20 位队友的上限，另留一次查名单和一次最终答复。
  for (let round = 0; round < 22; round++) {
    const replay = new TeamReplay();
    for await (const event of streamMessage({ ...input, messages }, sources, replay)) {
      if (event.type !== "done") { yield event; continue; }
      for (const field of Object.keys(total) as (keyof typeof total)[]) total[field] += event[field];
      const { content, calls } = replay.finish(event.stop, input.key.trim(), seen);
      if (!calls.length) {
        // 上下文占用按最后一次实际输入输出计算，费用统计则累计各次请求。
        yield { ...event, ...total, contextTokens: event.inputTokens + event.outputTokens };
        return;
      }
      if (round === 21) throw new DeepSeekMessageError("protocol");
      const results = [];
      for (const call of calls) {
        input.signal?.throwIfAborted();
        const result = await input.team(call);
        input.signal?.throwIfAborted();
        results.push({ type: "tool_result", tool_use_id: call.id, ...result });
      }
      messages.push({ role: "assistant", content }, { role: "user", content: results });
    }
  }
}
