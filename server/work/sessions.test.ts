import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workDirectory, WorkSessions, type WorkBinding } from "./sessions.ts";

let root: string;
let db: WorkSessions;
let binding: WorkBinding;

beforeEach(() => {
  root = workDirectory(mkdtempSync(join(tmpdir(), "deepseek-work-sessions-")));
  db = new WorkSessions(root);
  binding = {
    engine: "dsh", workspace: root, botId: "工程师", threadId: "线程", turnId: "一",
    instanceId: "deepseekOfficial", model: "deepseek-flash",
  };
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("工作请求记录", () => {
  it("在同一宿主跨连接去重，支持断线后按原进度只读接管", () => {
    const original = db.claim(binding, "测试原文不会落盘");
    expect(original.fresh).toBe(true);
    const { row } = original;
    expect(() => db.save(row, { phase: "submitted" })).toThrow();
    db.save(row, { workspaceId: "工作区", sessionId: "原生会话", phase: "submitted" });
    const competing = new WorkSessions(root);
    try {
      expect(competing.claim(binding, "测试原文不会落盘")).toEqual({ row, fresh: false });
      db.save(row, { phase: "running", seq: 11 });
      const stale = { ...row, seq: 10 };
      expect(() => competing.save(stale, { seq: 12 })).toThrow();
    } finally { competing.close(); }
    expect(() => db.claim(binding, "不同的任务")).toThrow();
    expect(() => db.claim({ ...binding, engine: "codex" }, "测试原文不会落盘")).toThrow();
    expect(() => db.save(row, { seq: 0 })).toThrow();
    expect(() => db.save(row, { sessionId: "其他会话" })).toThrow();
    db.close();
    expect(readFileSync(join(root, "work", "sessions.sqlite")).includes("测试原文不会落盘")).toBe(false);
    db = new WorkSessions(root);
    expect(db.claim(binding, "测试原文不会落盘")).toEqual({ row, fresh: false });
    db.save(row, { phase: "completed" });
    expect(() => db.save(row, { phase: "running" })).toThrow();
  });

  it("仅相同身份、工作区和渠道可复用会话，重置后清空续接游标", () => {
    const { row } = db.claim(binding, "摘要");
    db.save(row, { workspaceId: "工作区", sessionId: "会话", seq: 70, phase: "completed" });
    const second = db.claim({ ...binding, turnId: "二" }, "摘要").row;
    expect(second).toMatchObject({ seq: 70, workspaceId: "工作区", sessionId: "会话" });
    expect(second.requestId).not.toBe(row.requestId);
    expect(() => db.claim(binding, "摘要")).toThrow();
    db.save(second, { phase: "completed" });
    for (const changed of [{ botId: "另一位" }, { threadId: "另一条" }, { model: "另一款" }]) {
      const next = db.claim({ ...binding, turnId: "三", ...changed }, "摘要");
      expect(next.row).toMatchObject({ seq: 0, workspaceId: null, sessionId: null });
    }
    const fresh = db.claim({ ...binding, turnId: "四", model: "另一款" }, "摘要", true);
    expect(fresh.row).toMatchObject({ seq: 0, sessionId: null });
    expect(() => workDirectory("相对路径")).toThrow();
  });
});
