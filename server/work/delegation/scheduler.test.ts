import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDelegationProgress } from "./ledger.ts";
import { DelegationScheduler, type SubagentRuntime as Runtime } from "./scheduler.ts";

type Start = Parameters<Runtime["startActivation"]>[0];
type Activation = Awaited<ReturnType<Runtime["startActivation"]>>;
type Result = Awaited<Activation["result"]>;

const sessionId = "session-main";
const requestId = "request-1";
const parent = { session: { id: sessionId } };
const check = (verify: () => void) => vi.waitFor(verify, { interval: 5, timeout: 2_000 });
const atCapacity = () => Object.assign(new Error("没有空闲名额"), { code: "ACTIVATION_LIMIT_REACHED" });
const taskList = (count: number) => Array.from({ length: count }, (_, index) => ({
  label: "复核第" + (index + 1) + "项", prompt: "独立核对内部文档第" + (index + 1) + "节",
}));
function request(count = 4, concurrency = count) {
  return { parent, requestId, tasks: taskList(count), concurrency, signal: new AbortController().signal };
}
function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

// DSH 的容量查询不占位。模拟同树其他任务、启动时竞争，以及活动释放后才结算的结果。
function fixture() {
  const slots = { limit: 8, external: 0, occupied: 0, peak: 0, overflow: 0 };
  const active = () => slots.occupied + slots.external;
  const capacityOf = vi.fn<Runtime["capacityOf"]>(() => ({ running: active(), limit: slots.limit }));
  const started: Array<{
    spec: Start; childId: string; dispose: () => Promise<void>;
    finish: (reason?: string) => void; fail: () => void;
  }> = [];
  const startActivation = vi.fn<Runtime["startActivation"]>(async spec => {
    spec.signal.throwIfAborted();
    if (active() >= slots.limit) {
      slots.overflow++;
      throw atCapacity();
    }
    slots.occupied++;
    slots.peak = Math.max(slots.peak, slots.occupied);
    const number = started.length + 1;
    const { childId } = spec;
    const reply = pending<Result>();
    const finish = (stopReason = "completed") => reply.resolve({
      stopReason, output: [{ type: "text", text: "内部答复第" + number + "项" }],
    });
    const dispose = vi.fn(async () => { finish("aborted"); });
    const fail = () => reply.reject(new Error("捕获失败，不应回显私密内容"));
    const result = reply.promise.finally(() => { slots.occupied--; });
    started.push({ spec, childId, finish, fail, dispose });
    return { childId, result, dispose };
  });
  return { slots, started, runtime: { capacityOf, startActivation } };
}

let home: string;
let host: ReturnType<typeof fixture>;
let scheduler: DelegationScheduler;
function open() {
  return new DelegationScheduler({ home, runtime: host.runtime, pollMs: 3, waitMs: 2_000 });
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bot-delegation-"));
  host = fixture();
  scheduler = open();
});
afterEach(async () => {
  await scheduler.close();
  rmSync(home, { recursive: true, force: true });
});

describe("同一 DSH 会话的子智能体分工", () => {
  it("四项独立分工达到用户并发上限，按任务顺序归并倒序完成的结果", async () => {
    const input = request(4, 2);
    const done = scheduler.run(input);
    await check(() => expect(host.started).toHaveLength(2));
    host.started[1].finish();
    await check(() => expect(host.started).toHaveLength(3));
    host.started[2].finish();
    await check(() => expect(host.started).toHaveLength(4));
    host.started[3].finish();
    host.started[0].finish();
    const result = await done;
    expect(result).toMatchObject({ sessionId, requestId, phase: "completed" });
    expect(host.slots).toMatchObject({ peak: 2, occupied: 0, overflow: 0 });
    expect(host.runtime.capacityOf).toHaveBeenCalledWith(parent);
    expect(result.tasks.map(row => row.childId)).toEqual(host.started.map(run => run.childId));
    expect(result.tasks.map(row => row.output)).toEqual(input.tasks.map((_, index) => "内部答复第" + (index + 1) + "项"));
    for (const { spec } of host.started) {
      expect(spec.parent).toBe(parent);
      expect(spec).toMatchObject({ provider: "spawn", delivery: "caller" });
      expect(spec.name).toMatch(/^[a-z][a-z0-9-]{0,31}$/);
      expect(spec.name).not.toBe("lead");
      expect(spec.maxDepth).toBe(1);
    }
  });

  it("128 项共享树容量，已有成员占位时分批准入，同一请求只执行一次", async () => {
    host.slots.limit = 9;
    host.slots.external = 2;
    const input = request(128);
    const first = scheduler.run(input);
    const second = scheduler.run(input);
    let released = 0;
    while (released < 128) {
      const batchEnd = Math.min(released + 7, 128);
      await check(() => expect(host.started).toHaveLength(batchEnd));
      for (; released < batchEnd; released++) host.started[released].finish();
    }
    const [result] = await Promise.all([first, second]);
    expect(result.phase).toBe("completed");
    expect(result.tasks).toHaveLength(128);
    expect(new Set(result.tasks.map(item => item.childId)).size).toBe(128);
    expect(result.tasks.every(item => item.phase === "completed")).toBe(true);
    expect(host.slots).toMatchObject({ peak: 7, occupied: 0, overflow: 0 });
    expect(host.runtime.startActivation).toHaveBeenCalledTimes(128);
  });

  it("动态降额不打断已开始的工作，释放出新名额前暂停派发", async () => {
    host.slots.limit = 3;
    const done = scheduler.run(request());
    await check(() => expect(host.started).toHaveLength(3));
    host.slots.limit = 1;
    host.started[0].finish();
    host.started[1].finish();
    await check(() => expect(host.slots.occupied).toBe(1));
    expect(host.started).toHaveLength(3);
    expect(host.started[2].dispose).not.toHaveBeenCalled();
    host.started[2].finish();
    await check(() => expect(host.started).toHaveLength(4));
    host.started[3].finish();
    expect((await done).phase).toBe("completed");
    expect(host.slots.overflow).toBe(0);
  });

  it("查询后被其他任务抢到名额时只重试未获准的任务", async () => {
    host.runtime.startActivation.mockRejectedValueOnce(atCapacity());
    const done = scheduler.run(request());
    await check(() => expect(host.started).toHaveLength(4));
    for (const run of host.started) run.finish();
    expect((await done).phase).toBe("completed");
    expect(host.runtime.startActivation).toHaveBeenCalledTimes(5);
    expect(new Set(host.started.map(({ spec }) => JSON.stringify(spec.prompt))).size).toBe(4);
  });

  it("拒绝越界数量、非法并发数、重复内容和空任务，不分配子智能体", async () => {
    const tasks = taskList(4);
    const invalid = [
      request(3), request(129, 4), request(128, 129), request(4, 0), request(4, 5), request(4, 1.5),
      request(4, NaN), request(4, Infinity),
      { ...request(), requestId: " " }, { ...request(), parent: { session: { id: "a\nb" } } },
      { ...request(), tasks: [...tasks.slice(0, 3), { ...tasks[3], label: "说明".repeat(121) }] },
      { ...request(), tasks: [...tasks.slice(0, 3), { ...tasks[3], prompt: "说明".repeat(4097) }] },
      { ...request(), tasks: [...tasks.slice(0, 3), { ...tasks[3], prompt: tasks[0].prompt.replace("1", "１") }] },
      { ...request(), tasks: [...tasks.slice(0, 3), { ...tasks[3], prompt: tasks[0].prompt }] },
      { ...request(), tasks: [...tasks.slice(0, 3), { ...tasks[3], prompt: "   " }] },
    ];
    for (const input of invalid) await expect(scheduler.run(input)).rejects.toThrow();
    expect(host.runtime.startActivation).not.toHaveBeenCalled();
  });

  it("子任务失败和基础设施异常各自记录，其他任务仍可完成", async () => {
    host.runtime.startActivation.mockRejectedValueOnce(Object.assign(new Error("启动失败，不应回显私密内容"), { code: "NO_PROVIDER" }));
    const done = scheduler.run(request());
    await check(() => expect(host.started).toHaveLength(3));
    host.started[0].finish("error");
    host.started[1].fail();
    host.started[2].finish();
    const result = await done;
    expect(result.phase).toBe("failed");
    expect(result.tasks.filter(task => task.phase === "failed")).toHaveLength(3);
    expect(result.tasks.filter(task => task.phase === "completed")).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("私密内容");
    expect(host.runtime.startActivation).toHaveBeenCalledTimes(4);
  });

  it("取消只处置对应请求已发布的活动，不再启动等候任务", async () => {
    const done = scheduler.run(request(4, 2));
    await check(() => expect(host.started).toHaveLength(2));
    expect(scheduler.cancel("其他会话", requestId)).toBe(false);
    expect(scheduler.cancel(sessionId, "其他请求")).toBe(false);
    expect(scheduler.cancel(sessionId, requestId)).toBe(true);
    const result = await done;
    expect(result.phase).toBe("cancelled");
    expect(result.tasks.every(task => task.phase === "cancelled")).toBe(true);
    expect(host.started).toHaveLength(2);
    for (const run of host.started) expect(run.dispose).toHaveBeenCalledOnce();
    expect(host.slots.occupied).toBe(0);
  });

  it("停止与启动回执交错时也能处置已发布的活动", async () => {
    const controller = new AbortController();
    const release = pending<void>();
    const start = host.runtime.startActivation.getMockImplementation()!;
    host.runtime.startActivation.mockImplementationOnce(async spec => {
      const activation = await start(spec);
      await release.promise;
      return activation;
    });
    const done = scheduler.run({ ...request(4, 1), signal: controller.signal });
    await check(() => expect(host.started).toHaveLength(1));
    controller.abort();
    release.resolve();
    expect((await done).phase).toBe("cancelled");
    expect(host.started).toHaveLength(1);
    expect(host.started[0].dispose).toHaveBeenCalledOnce();
    expect(host.slots.occupied).toBe(0);
  });

  it("在所有名额被占用时响应父会话停止，等待中的工作不会自动补发", async () => {
    host.slots.external = host.slots.limit;
    const controller = new AbortController();
    const done = scheduler.run({ ...request(), signal: controller.signal });
    await check(() => expect(host.runtime.capacityOf).toHaveBeenCalled());
    controller.abort();
    expect((await done).phase).toBe("cancelled");
    host.slots.external = 0;
    expect(host.runtime.startActivation).not.toHaveBeenCalled();
  });

  it("同一请求绑定原会话与内容，重启后只读复查且不保存任务正文和答复", async () => {
    const input = request();
    const done = scheduler.run(input);
    await check(() => expect(host.started).toHaveLength(4));
    const changed = taskList(4);
    changed[0].prompt = "更改后的任务";
    await expect(scheduler.run({ ...input, tasks: changed })).rejects.toThrow();
    for (const run of host.started) run.finish();
    const result = await done;
    await scheduler.close();
    scheduler = open();
    expect(await scheduler.query("其他会话", requestId)).toBeUndefined();
    expect(await scheduler.query(sessionId, "另一个请求")).toBeUndefined();
    const resumed = await scheduler.query(sessionId, requestId);
    expect(resumed?.phase).toBe("completed");
    expect(resumed?.tasks.map(task => task.childId)).toEqual(result.tasks.map(task => task.childId));
    expect((await scheduler.run(input)).phase).toBe("completed");
    expect(host.runtime.startActivation).toHaveBeenCalledTimes(4);
    for (const entry of readdirSync(home, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const contents = readFileSync(join(entry.parentPath, entry.name));
      expect(contents.includes("独立核对内部文档")).toBe(false);
      expect(contents.includes("内部答复第")).toBe(false);
    }
  });

  it("运行期间宿主意外退出，重启后读取未完成的记录并拒绝重复派发", async () => {
    const input = request(4, 2);
    const done = scheduler.run(input);
    await check(() => expect(host.started).toHaveLength(2));
    host.started[0].finish();
    await check(() => expect(host.started).toHaveLength(3));
    const recovered = mkdtempSync(join(home, "restore-"));
    // 停在两个尚未返回的子任务上，复制最后一次已经提交的数据库。
    copyFileSync(join(home, "delegations.sqlite"), join(recovered, "delegations.sqlite"));
    const observer = new DelegationScheduler({ home: recovered, runtime: host.runtime });
    try {
      const snapshot = await observer.query(sessionId, requestId);
      expect(snapshot?.phase).toBe("interrupted");
      expect(snapshot?.tasks.filter(task => task.phase === "completed")).toHaveLength(1);
      expect((await observer.run(input)).phase).toBe("interrupted");
      expect(host.runtime.startActivation).toHaveBeenCalledTimes(3);
    } finally {
      await observer.close();
      scheduler.cancel(sessionId, requestId);
      await done;
    }
  });

  it("子任务活动编号须来自原父会话，首个编号写入后拒绝迟到事件", async () => {
    const done = scheduler.run(request());
    await check(() => expect(host.started).toHaveLength(4));
    const id = host.started[0].childId;
    scheduler.observeRun({ id, parentSessionId: "其他会话", runId: "其他活动" });
    scheduler.observeRun({ id, parentSessionId: sessionId, runId: "本次执行" });
    scheduler.observeRun({ id, parentSessionId: sessionId, runId: "迟到的记录" });
    for (const run of host.started) run.finish();
    await done;
    scheduler.observeRun({ id, parentSessionId: sessionId, runId: "任务结束后" });
    const recovered = scheduler.query(sessionId, requestId);
    expect(recovered?.tasks[0]).toMatchObject({ childId: id, runId: "本次执行" });
    expect(recovered?.tasks.slice(1).every(task => !task.runId)).toBe(true);
  });

  it("分工授权限制数量、并发、所属会话和宿主，撤销不影响另一宿主", () => {
    const first = { count: 4, concurrency: 2 };
    const { ledger } = scheduler;
    ledger.grant(sessionId, requestId, first, "host-a");
    ledger.grant(sessionId, requestId, first, "host-a");
    expect(ledger.granted(sessionId, requestId, "host-a")).toMatchObject(first);
    expect(ledger.granted(sessionId, requestId, "host-b")).toBeUndefined();
    expect(ledger.granted("other", requestId, "host-a")).toBeUndefined();
    expect(() => ledger.grant(sessionId, requestId, first, "host-b")).toThrow();
    expect(() => ledger.grant(sessionId, requestId, { ...first, concurrency: 4 }, "host-a")).toThrow();
    expect(() => ledger.grant(sessionId, "extra", { ...first, count: 129 }, "host-a")).toThrow();
    ledger.grant(sessionId, "other", first, "host-b");
    ledger.revoke(sessionId, requestId, "host-b");
    expect(ledger.granted(sessionId, requestId, "host-a")).toMatchObject(first);
    ledger.revokeOwner("host-a");
    expect(ledger.granted(sessionId, requestId, "host-a")).toBeUndefined();
    expect(ledger.granted(sessionId, "other", "host-b")).toMatchObject(first);
  });

  it("名额长时间耗尽时按时结束，按原请求复查不会再次抢位", async () => {
    await scheduler.close();
    scheduler = new DelegationScheduler({ home, runtime: host.runtime, pollMs: 3, waitMs: 15 });
    host.slots.external = host.slots.limit;
    const input = request();
    const timedOut = await scheduler.run(input);
    expect(timedOut.phase).toBe("failed");
    expect(timedOut.tasks.every(task => task.phase === "failed")).toBe(true);
    host.slots.external = 0;
    expect((await scheduler.run(input)).phase).toBe("failed");
    expect(host.runtime.startActivation).not.toHaveBeenCalled();
  });

  it("未启动 DSH 时可只读查看已完成任务，旧目录缺失时不创建目录和数据库", async () => {
    const missing = join(home, "old-profile");
    expect(readDelegationProgress(missing, sessionId, requestId)).toBeUndefined();
    expect(existsSync(missing)).toBe(false);
    const done = scheduler.run(request());
    await check(() => expect(host.started).toHaveLength(4));
    for (const run of host.started) run.finish();
    await done;
    const completed = scheduler.query(sessionId, requestId);
    await scheduler.close();
    const path = join(home, "delegations.sqlite");
    const before = readFileSync(path);
    expect(readDelegationProgress(home, sessionId, requestId)).toEqual(completed);
    expect(readDelegationProgress(home, "other", requestId)).toBeUndefined();
    expect(readDelegationProgress(home, sessionId, "other")).toBeUndefined();
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it("离线查看将运行中任务呈现为中断，原调度器记录保持原状", async () => {
    const done = scheduler.run(request(4, 2));
    await check(() => expect(host.started).toHaveLength(2));
    host.started[0].finish();
    await check(() => expect(host.started).toHaveLength(3));
    const original = scheduler.query(sessionId, requestId);
    expect(original?.phase).toBe("running");
    const view = readDelegationProgress(home, sessionId, requestId);
    expect(view?.phase).toBe("interrupted");
    expect(view?.tasks.map(task => task.phase)).toEqual(["completed", "interrupted", "interrupted", "interrupted"]);
    expect(scheduler.query(sessionId, requestId)).toEqual(original);
    scheduler.cancel(sessionId, requestId);
    expect((await done).phase).toBe("cancelled");
  });

  it("不同父会话可独立使用相同请求编号", async () => {
    const first = scheduler.run(request());
    const second = scheduler.run({ ...request(), parent: { session: { id: "other" } } });
    await check(() => expect(host.started).toHaveLength(8));
    for (const run of host.started) run.finish();
    const [a, b] = await Promise.all([first, second]);
    expect(a.sessionId).not.toBe(b.sessionId);
    const ids = new Set(a.tasks.map(item => item.childId));
    expect(b.tasks.some(item => ids.has(item.childId))).toBe(false);
  });
});
