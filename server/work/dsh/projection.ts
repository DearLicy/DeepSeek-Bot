import { isAbsolute, relative, sep } from "node:path";
import type { DshEvent, DshStatus } from "./types.ts";

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function recordSeq(record: unknown): number {
  const seq = object(object(record).event).seq;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) throw new Error("Invalid DSH sequence");
  return seq;
}

function presentationPaths(value: unknown, workspace: string): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const entry of value) {
    const path = text(object(entry).path);
    if (!path || path.includes("\0")) continue;
    const local = relative(workspace, isAbsolute(path) ? path : workspace + sep + path);
    if (!local || local === ".." || local.startsWith(".." + sep) || isAbsolute(local)) continue;
    result.push(local);
  }
  return result;
}

const tokens = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

// Session records include full prompts, tool arguments and model-private streams.
// Only the fields selected below may cross back to Bot.
export function projectHistory(
  records: unknown[],
  afterSeq: number,
  workspace: string,
  redact: (value: string) => string,
): Pick<DshStatus, "events" | "activeRequestId" | "outcome" | "outcomeRequestId" | "output"> {
  const events: DshEvent[] = [];
  let requestId: string | undefined;
  let output: string | undefined;
  let outcome: DshStatus["outcome"];
  let outcomeRequestId: string | undefined;
  let start: DshEvent | undefined;
  let lastSeq = -1;
  for (const record of records) {
    const seq = recordSeq(record);
    if (seq <= lastSeq) continue;
    lastSeq = seq;
    const { type, data: raw } = object(object(record).event);
    const data = object(raw);
    const message = object(data.message);
    const source = object(data.source);
    const event: DshEvent = { seq, kind: text(type), text: "" };
    const callId = text(data.callId ?? message.callId ?? message.toolCallId);
    if (callId) event.callId = redact(callId);
    switch (type) {
      case "turn/start":
        requestId = undefined;
        output = undefined;
        outcome = undefined;
        outcomeRequestId = undefined;
        start = event;
        event.text = "开始工作";
        break;
      case "user/message": {
        if (source.kind === "user" || source.kind === "retry") {
          if (!text(source.rpcId)) continue;
          requestId = redact(text(source.rpcId));
          if (start) start.requestId = requestId;
          event.text = "已接收工作请求";
        } else if (source.kind === "subagent-settled") {
          event.kind = "subagent/end";
          event.subagentId = redact(text(source.senderSessionId));
          event.ok = source.stopReason === "completed";
          event.text = text(source.summary) || "子智能体已返回";
        } else continue;
        break;
      }
      case "step/start":
        event.text = "模型调用 " + String(typeof data.step === "number" ? data.step : "");
        break;
      case "assistant/message": {
        const parts = Array.isArray(message.content) ? message.content.map(object) : [];
        const visible = parts.filter(part => part.type === "text").map(part => text(part.text)).join("\n");
        const usage = object(data.usage);
        if (tokens(usage.inputTokens) && tokens(usage.outputTokens)) {
          event.usage = { input: usage.inputTokens, output: usage.outputTokens };
          if (tokens(usage.cacheReadTokens)) event.usage.cachedInput = usage.cacheReadTokens;
        }
        if (visible) output = redact(visible).slice(0, 100_000);
        event.text = visible;
        break;
      }
      case "tool/call":
        event.tool = redact(text(data.name));
        event.text = event.tool;
        break;
      case "tool/result":
        event.ok = message.isError !== true && !data.error;
        event.text = event.ok ? "工具已完成" : "工具执行失败";
        break;
      case "approval/asked":
        if (text(data.id)) event.approvalId = redact(text(data.id));
        event.tool = redact(text(data.toolName));
        event.text = "等待审批 · " + event.tool;
        break;
      case "approval/decided":
        if (text(data.id)) event.approvalId = redact(text(data.id));
        event.ok = data.outcome === "allowed-once";
        event.text = event.ok ? "已允许一次" : "未授权";
        break;
      case "deliverables/presented":
        event.files = presentationPaths(data.files, workspace).map(redact);
        event.text = event.files.join(", ");
        break;
      case "workspace/changes":
        event.text = "工作区有变更";
        break;
      case "subagent/catalog":
        event.kind = "subagent/start";
        event.subagentId = redact(text(data.childId));
        event.text = text(data.label) || text(data.name) || "子智能体";
        break;
      case "turn/end": {
        const reason = object(data.reason).kind;
        outcome = reason === "completed" ? "completed" : reason === "aborted" ? "cancelled" : "failed";
        outcomeRequestId = requestId;
        event.ok = outcome === "completed";
        event.text = outcome;
        start = undefined;
        break;
      }
      default: continue;
    }
    if (requestId) event.requestId = requestId;
    event.text = redact(event.text).slice(0, type === "assistant/message" ? 100_000 : 4096);
    if (seq > afterSeq) events.push(event);
    if (type === "turn/end") requestId = undefined;
  }
  return {
    events,
    ...(requestId ? { activeRequestId: requestId } : {}),
    ...(outcome ? { outcome, outcomeRequestId, output } : {}),
  };
}


// Gateway deliveries carry callId but no audit id. Match only one open ask.
export function pendingApprovals(records: unknown[]): Map<string, string> {
  const open = new Map<string, string>();
  for (const record of records) {
    const event = object(object(record).event);
    const data = object(event.data);
    if (event.type === "turn/start" || event.type === "turn/end") open.clear();
    if (event.type === "approval/asked" && text(data.id) && text(data.callId)) open.set(text(data.id), text(data.callId));
    if (event.type === "approval/decided") open.delete(text(data.id));
  }
  const matches = new Map<string, string>();
  for (const [id, callId] of open) matches.set(callId, matches.has(callId) ? "" : id);
  return matches;
}
