import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createDshHost } from "./host.ts";
import { pendingApprovals, projectHistory } from "./projection.ts";

const workspace = resolve("fixture");
const event = (seq: number, type: string, data: unknown = {}) => ({ type: "event", event: { type, seq, data } });
const user = (seq: number, rpcId: string) => event(seq, "user/message", { source: { kind: "user", rpcId } });
const answer = (seq: number, text: string) => event(seq, "assistant/message", {
  message: { content: [{ type: "text", text }, { type: "reasoning", text: "private" }] },
  usage: { inputTokens: 50, outputTokens: 12, cacheReadTokens: 40 },
  stream: ["private"],
});
const redact = (s: string) => s.replaceAll("secret", "[redacted]");

describe("DSH Session projection", () => {
  it("preserves request ownership past the acknowledged cursor and filters internal records", () => {
    const history = [
      event(0, "turn/start"), user(1, "one"), event(2, "request/header", { system: "private" }),
      event(3, "tool/call", { callId: "f", name: "edit", arguments: "private" }),
      event(4, "tool/result", { message: { callId: "f", content: "private" } }),
      answer(5, "ok secret"), event(6, "turn/end", { reason: { kind: "completed" } }),
    ];
    const snapshot = projectHistory(history, 1, workspace, redact);
    expect(snapshot.events).toMatchObject([
      { requestId: "one", kind: "tool/call", callId: "f", tool: "edit" },
      { requestId: "one", kind: "tool/result", callId: "f", ok: true },
      { requestId: "one", kind: "assistant/message", usage: { input: 50, output: 12, cachedInput: 40 } },
      { requestId: "one", kind: "turn/end", ok: true },
    ]);
    expect(snapshot.output).toBe("ok [redacted]");
    expect(snapshot.outcomeRequestId).toBe("one");
    expect(JSON.stringify(snapshot)).not.toMatch(/private|secret/);
    expect(projectHistory(history, 6, workspace, redact).events).toEqual([]);
    const next = projectHistory([...history, event(7, "turn/start"), user(8, "two")], 6, workspace, redact);
    expect(next.activeRequestId).toBe("two");
    expect(next.outcomeRequestId).toBeUndefined();
    expect(next.output).toBeUndefined();
  });

  it("replays durable child ids and reports only workspace-relative deliverables", () => {
    const result = projectHistory([
      event(0, "turn/start"), user(1, "s"),
      event(2, "subagent/catalog", { childId: "agent-4", label: "research" }),
      event(3, "user/message", { source: { kind: "subagent-settled", senderSessionId: "agent-4", stopReason: "error" } }),
      event(4, "deliverables/presented", { files: [{ path: "../outside" }, { path: "report.md" }] }),
      event(5, "approval/decided", { outcome: "rejected" }),
      event(6, "turn/end", { reason: { kind: "aborted" } }),
    ], 1, workspace, redact);
    expect(result.events).toMatchObject([
      { kind: "subagent/start", subagentId: "agent-4" },
      { kind: "subagent/end", subagentId: "agent-4", ok: false },
      { kind: "deliverables/presented", files: ["report.md"] },
      { kind: "approval/decided", ok: false },
      { kind: "turn/end", requestId: "s", ok: false },
    ]);
    expect(result.outcome).toBe("cancelled");
  });

  it("matches one pending audit id per tool call and never infers permission after a withdrawal", () => {
    const records = [event(1, "approval/asked", { id: "a", callId: "call" })];
    expect(pendingApprovals(records).get("call")).toBe("a");
    records.push(event(2, "approval/asked", { id: "b", callId: "call" }));
    expect(pendingApprovals(records).get("call")).toBeFalsy();
    records.push(event(3, "approval/decided", { id: "a", outcome: "cancelled" }));
    expect(pendingApprovals(records).get("call")).toBe("b");
    records.push(event(4, "approval/decided", { id: "b", outcome: "allowed-once" }));
    expect(pendingApprovals(records).get("call")).toBeUndefined();
    expect(projectHistory(records, 2, workspace, redact).events).toMatchObject([
      { approvalId: "a", ok: false }, { approvalId: "b", ok: true },
    ]);
  });

  it("keeps long responses consistent with the terminal output and ignores repeated sequences", () => {
    const message = "中".repeat(5000);
    const row = answer(2, message);
    const result = projectHistory([event(0, "turn/start"), user(1, "x"), row, row,
      event(3, "turn/end", { reason: { kind: "completed" } })], 1, workspace, redact);
    expect(result.events).toHaveLength(2);
    expect(result.events[0]?.text).toBe(message);
    expect(result.output).toBe(message);
  });

  it("rejects non-loopback gateways, embedded credentials and relative child paths before launch", () => {
    const options = {
      home: resolve("home"), workspace, nodeBin: resolve("node"), dshBin: resolve("dsh"),
      modelToken: "temporary", modelBaseUrl: "http://127.0.0.1:9000",
    };
    for (const modelBaseUrl of ["https://vendor.test", "http://127.0.0.1:9000@other.test", "http://127.0.0.1:9000/?key=x"]) {
      expect(() => createDshHost({ ...options, modelBaseUrl })).toThrow(/loopback/);
    }
    expect(() => createDshHost({ ...options, nodeBin: "node" })).toThrow(/absolute/);
    expect(() => createDshHost({ ...options, home: workspace })).toThrow(/independent/);
  });
});
