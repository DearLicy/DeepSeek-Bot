import { createHash, randomUUID } from "node:crypto";
import { checkIdentity, checkPlan, DelegationLedger, type DelegationSnapshot, type TaskProgress } from "./ledger.ts";

type Parent = { session: { id: string } };
type Task = { label: string; prompt: string };
type TaskResult = TaskProgress & { output?: string };
type Batch = Omit<DelegationSnapshot, "tasks"> & { tasks: TaskResult[] };
type Activation = {
  childId: string;
  result: Promise<{ stopReason: string; output: readonly { type: string; text?: string }[] }>;
  dispose(): Promise<void>;
};
export type SubagentRuntime = {
  capacityOf(parent: Parent): { running: number; limit: number };
  resolveMaxDepth?(): number | undefined;
  startActivation(input: {
    parent: Parent; provider: "spawn"; delivery: "caller"; childId: string; name: string; label: string;
    prompt: { type: "text"; text: string }[]; signal: AbortSignal; maxDepth: number;
  }): Promise<Activation>;
};
type Options = { home: string; runtime: SubagentRuntime; pollMs?: number; waitMs?: number };
type Request = { parent: Parent; requestId: string; tasks: Task[]; concurrency: number; signal: AbortSignal };
type Active = { cancel: AbortController; done: Promise<Batch> };
const keyOf = (sessionId: string, requestId: string) => JSON.stringify([sessionId, requestId]);

function validate(tasks: Task[], concurrency: number) {
  if (!Array.isArray(tasks)) throw new Error("缺少子任务清单。");
  checkPlan({ count: tasks.length, concurrency });
  const distinct = new Set<string>();
  return Array.from(tasks, task => {
    const label = typeof task?.label === "string" ? task.label.trim() : "";
    const prompt = typeof task?.prompt === "string" ? task.prompt.trim() : "";
    const normalized = prompt.normalize("NFKC").replace(/\s+/gu, " ");
    if (!label || label.length > 120 || /\p{Cc}/u.test(label) || !prompt || prompt.length > 4096 ||
        prompt.includes("\0") || distinct.has(normalized)) {
      throw new Error("请为每个子任务提供简短标题和互不重复的独立任务说明。");
    }
    distinct.add(normalized);
    return { label, prompt };
  });
}

/** 调用 DSH 原生子智能体。启动前逐个确认名额，已发布的任务并行执行。 */
export class DelegationScheduler {
  readonly ledger: DelegationLedger;
  private readonly options: Options;
  private readonly jobs = new Map<string, Active>();
  private readonly children = new Map<string, { batch: Batch; task: TaskResult }>();
  private closing?: Promise<void>;

  constructor(options: Options) {
    this.options = options;
    this.ledger = new DelegationLedger(options.home);
    this.ledger.recover();
  }

  query(sessionId: string, requestId: string) {
    return this.ledger.query(sessionId, requestId);
  }

  cancel(sessionId: string, requestId: string) {
    const active = this.jobs.get(keyOf(sessionId, requestId));
    if (!active || active.cancel.signal.aborted) return false;
    active.cancel.abort();
    return true;
  }

  observeRun(event: { id: string; parentSessionId: string; runId: string }) {
    const item = this.children.get(event.id);
    if (!item || item.batch.sessionId !== event.parentSessionId || item.task.runId) return;
    item.task.runId = checkIdentity(event.runId);
  }

  async run(input: Request): Promise<Batch> {
    if (this.closing) throw new Error("工作引擎已经关闭。");
    const sessionId = checkIdentity(input.parent?.session?.id);
    const requestId = checkIdentity(input.requestId);
    const { concurrency, parent } = input;
    const tasks = validate(input.tasks, concurrency);
    const digest = createHash("sha256").update(JSON.stringify([tasks, concurrency])).digest("hex");
    const key = keyOf(sessionId, requestId);
    const batch: Batch = {
      sessionId, requestId, concurrency, phase: "running",
      tasks: tasks.map((_, index) => ({ index, phase: "waiting" })),
    };
    if (!this.ledger.claim(batch, digest)) {
      const previous = this.ledger.query(sessionId, requestId, digest);
      if (!previous) throw new Error("无法确认上次请求状态，不会重复派发。");
      return this.jobs.get(key)?.done ?? previous;
    }
    const cancel = new AbortController();
    const signal = AbortSignal.any([input.signal, cancel.signal]);
    const done = Promise.resolve().then(() => this.schedule(parent, batch, tasks, signal))
      .finally(() => { this.jobs.delete(key); });
    this.jobs.set(key, { cancel, done });
    return done;
  }

  private async schedule(parent: Parent, batch: Batch, tasks: Task[], signal: AbortSignal): Promise<Batch> {
    const { runtime, pollMs = 250, waitMs = 300_000 } = this.options;
    const active = new Map<number, Activation>();
    const settling = new Set<Promise<void>>();
    const disposing = new Set<Promise<void>>();
    const localCancel = new AbortController();
    const stop = AbortSignal.any([signal, localCancel.signal]);
    let interrupted = false;
    let wake: (() => void) | undefined;
    const pause = () => new Promise<void>(resolve => {
      const timer = setTimeout(() => { wake = undefined; resolve(); }, pollMs);
      wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
    });
    const snapshot = () => {
      try { this.ledger.save(batch); }
      catch { interrupted = true; localCancel.abort(); }
    };
    const release = (activation: Activation) => {
      const disposal = Promise.resolve().then(() => activation.dispose()).catch(() => { interrupted = true; });
      disposing.add(disposal);
    };
    const halt = () => { for (const activation of active.values()) release(activation); wake?.(); };
    stop.addEventListener("abort", halt, { once: true });
    const maxText = Math.min(4096, Math.floor(49152 / tasks.length));
    const watch = (task: TaskResult, activation: Activation) => {
      active.set(task.index, activation);
      const finished = activation.result.then(result => {
        task.phase = stop.aborted || result.stopReason === "aborted" ? "cancelled"
          : result.stopReason === "completed" ? "completed" : "failed";
        if (task.phase === "completed") {
          task.output = result.output.filter(part => part.type === "text" && typeof part.text === "string")
            .map(part => part.text).join("\n").slice(0, maxText).replace(/[\uD800-\uDBFF]$/, "");
        }
      }).catch(() => { task.phase = stop.aborted ? "cancelled" : "failed"; }).finally(() => {
        active.delete(task.index);
        this.children.delete(activation.childId);
        settling.delete(finished);
        snapshot();
        wake?.();
      });
      settling.add(finished);
      if (stop.aborted) release(activation);
    };
    let index = 0;
    let waitingSince = Date.now();
    try {
      while (index < tasks.length && !stop.aborted) {
        const { running, limit } = runtime.capacityOf(parent);
        if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(running) || running < 0 || limit < 0) {
          throw new Error("无法确认子智能体容量。");
        }
        if (active.size >= batch.concurrency || running >= limit) {
          if (active.size) waitingSince = Date.now();
          else if (Date.now() - waitingSince >= waitMs) break;
          await pause();
          continue;
        }
        const task = batch.tasks[index];
        const childId = randomUUID();
        task.phase = "starting";
        task.childId = childId;
        this.children.set(childId, { batch, task });
        snapshot();
        if (stop.aborted) break;
        try {
          const activation = await runtime.startActivation({
            provider: "spawn", parent, childId, delivery: "caller", signal: stop,
            name: "bot-" + childId.slice(0, 12) + "-" + (index + 1),
            label: tasks[index].label, prompt: [{ type: "text", text: tasks[index].prompt }],
            maxDepth: Math.min(1, runtime.resolveMaxDepth?.() ?? 1),
          });
          task.phase = "running";
          task.childId = activation.childId;
          watch(task, activation);
        } catch (error) {
          this.children.delete(childId);
          delete task.childId;
          delete task.runId;
          if (stop.aborted) break;
          if ((error as { code?: string })?.code === "ACTIVATION_LIMIT_REACHED" && Date.now() - waitingSince < waitMs) {
            task.phase = "waiting";
            snapshot();
            await pause();
            continue;
          }
          task.phase = "failed";
        }
        snapshot();
        index++;
        waitingSince = Date.now();
      }
      await Promise.all(settling);
    } catch {
      interrupted = true;
      localCancel.abort();
      await Promise.allSettled(settling);
    } finally {
      stop.removeEventListener("abort", halt);
      await Promise.allSettled(disposing);
    }
    for (const task of batch.tasks) {
      if (task.childId) this.children.delete(task.childId);
      if (["waiting", "starting", "running"].includes(task.phase)) {
        task.phase = interrupted ? "interrupted" : signal.aborted ? "cancelled" : "failed";
      }
    }
    batch.phase = interrupted ? "interrupted" : signal.aborted ? "cancelled"
      : batch.tasks.every(task => task.phase === "completed") ? "completed" : "failed";
    this.ledger.save(batch);
    return batch;
  }

  close() {
    return this.closing ??= (async () => {
      const jobs = [...this.jobs.values()];
      for (const job of jobs) job.cancel.abort();
      await Promise.allSettled(jobs.map(job => job.done));
      this.ledger.close();
    })();
  }
}
