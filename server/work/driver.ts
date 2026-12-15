import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  newEventId, type ProviderAdapter, type ProviderInstance, type RequestOutcome, type RuntimeEvent,
  type RuntimeEventListener, type SendTurnInput, type TurnStartResult,
} from "../contracts.ts";
import { redactSecretsInText } from "../redact.ts";
import { createWorkCli } from "./cli.ts";
import { createDshHost } from "./dsh/host.ts";
import type { DshEvent, DshHost, DshStatus } from "./dsh/types.ts";
import { startModelGateway, type ModelGateway, type WorkModelTarget } from "./gateway/index.ts";
import { readDelegationProgress, type DelegationPlan } from "./delegation/ledger.ts";
import type { ManagedEngine } from "./installer.ts";
import { recoverWork, workProof, type WorkOrigin, type WorkRecoveryHost } from "./recovery.ts";
import {
  workDigest, workDirectory, workFinished, WorkSessions, type WorkEngine, type WorkSession,
} from "./sessions.ts";

export type { WorkEngine, WorkSession } from "./sessions.ts";

export type WorkFiles = Pick<WorkSession, "botId" | "threadId" | "turnId" | "workspace"> & { paths: string[]; grant?: string };
export type WorkDriverOptions = {
  dataDir: string;
  runtime: (engine: WorkEngine) => ManagedEngine | Promise<ManagedEngine>;
  publish: RuntimeEventListener;
  onFiles?: (files: WorkFiles) => void | Promise<void>;
  gateway?: typeof startModelGateway;
  dsh?: typeof createDshHost;
  cli?: typeof createWorkCli;
  pollMs?: number;
};
export type WorkTurnOptions = {
  engine: WorkEngine;
  turnId: string;
  target: WorkModelTarget;
  workspace?: string;
  /** 已授权的连接只跟踪现有请求。宿主启动单独执行离线核对，不会走此入口。 */
  reconnect?: boolean;
  origin?: () => WorkOrigin | undefined;
  grant?: string;
  claimDelegation?: () => DelegationPlan | undefined;
};
type Body<T = RuntimeEvent> = T extends RuntimeEvent
  ? Omit<T, "provider" | "providerInstanceId" | "threadId" | "turnId" | "eventId" | "createdAt"> : never;
type Decision = Parameters<ProviderAdapter["respondToRequest"]>[2];
type Card = DshStatus["requests"][number] & { answering?: boolean };
type Profile = { host: DshHost; workspaceId: string; gate: ModelGateway; credential: string };
type Running = {
  row: WorkSession;
  start: Promise<TurnStartResult>;
  interrupt: () => Promise<void>;
  respond: (requestId: string, decision: Decision) => Promise<RequestOutcome>;
  release: () => Promise<void>;
  enginePid: () => number | undefined;
};

const providerFor = { codex: "codex", claude: "claudeAgent", dsh: "deepseekAgent" } as const;
const threadKey = (botId: string, threadId: string) => workDigest([botId, threadId]);
const homeKey = (row: WorkSession) => workDigest([
  row.hostId, row.engine, row.workspace, row.botId, row.threadId, row.instanceId, row.model,
]);
const cardKey = (row: WorkSession, id: string) => "work-" + workDigest([row.requestId, id]).slice(0, 32);
const activeTarget = (target: WorkModelTarget) => !target.signal?.aborted && target.active?.() !== false;

function reportedFiles(workspace: string, input: string[]) {
  const paths = new Set<string>();
  const within = (file: string) => {
    const name = relative(workspace, file);
    return name && name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name);
  };
  for (const candidate of input.slice(0, 128)) {
    if (!candidate || /[\x00-\x1f]/.test(candidate)) continue;
    try {
      const resolved = resolve(workspace, candidate);
      if (!within(resolved)) continue;
      const path = realpathSync.native(resolved);
      if (within(path) && statSync(path).isFile()) paths.add(path);
    } catch { /* 已删除的文件和损坏的链接不作为成果。 */ }
  }
  return [...paths];
}

function fileLinks(paths: string[]) {
  return paths.map(path => {
    const name = basename(path).replaceAll("\\", "\\\\").replace(/[[\]]/g, "\\$&");
    return `- [${name}](<${pathToFileURL(path).href}>)`;
  }).join("\n");
}

// 操作现场只属于一个 Bot 的一个线程。DSH 在一轮完成后保持可见，授权撤销即关闭。
export function createWorkDriver(options: WorkDriverOptions) {
  const sessions = new WorkSessions(options.dataDir);
  const active = new Map<string, Running>();
  const profiles = new Map<string, Profile>();
  const opening = new Map<string, Promise<Profile>>();
  const gateway = options.gateway ?? startModelGateway;
  const home = (row: WorkSession) => join(options.dataDir, "work", "engines", homeKey(row));
  let closed = false;

  async function drop(key: string, profile: Profile) {
    if (profiles.get(key) !== profile) return;
    profiles.delete(key);
    await Promise.allSettled([profile.host.close(), profile.gate.close()]);
  }

  async function profileFor(row: WorkSession, target: WorkModelTarget): Promise<Profile> {
    if (closed || row.engine !== "dsh" || target.instanceId !== row.instanceId || target.model !== row.model ||
        !activeTarget(target) || workDirectory(row.workspace) !== row.workspace) {
      throw new Error("当前授权无法打开这项工作。");
    }
    const key = homeKey(row);
    const credential = workDigest([target.url, target.key, target.protocol, target.headers,
      target.thinking, target.effort, target.search === true]);
    const pending = opening.get(key);
    if (pending) {
      const opened = await pending;
      if (opened.credential !== credential) throw new Error("工作渠道已变更，请重新打开。");
      return opened;
    }
    const open = async (): Promise<Profile> => {
      const existing = profiles.get(key);
      if (existing && existing.credential === credential && existing.gate.renew()) return existing;
      if (existing && active.get(threadKey(row.botId, row.threadId))?.row.requestId === row.requestId &&
          row.phase !== "preparing") throw new Error("当前工作仍在使用原来的模型授权。");
      if (existing) await drop(key, existing);
      const runtime = await options.runtime("dsh");
      if (runtime.id !== "dsh" || closed) throw new Error("DSH 工作环境不可用。");
      const gate = await gateway({ engine: "dsh", target });
      let host: DshHost | undefined;
      try {
        const official = target.instanceId === "deepseekOfficial";
        host = (options.dsh ?? createDshHost)({
          home: home(row), workspace: row.workspace, nodeBin: runtime.node,
          dshBin: runtime.command === runtime.node ? runtime.args[0]! : runtime.command,
          modelBaseUrl: official ? gate.url : gate.baseUrl, modelToken: gate.token,
          protocol: official ? "deepseek" : "openai", model: gate.model,
        });
        const { workspaceId } = await host.start();
        if (closed || !workspaceId || gate.signal.aborted || !activeTarget(target) ||
            (row.workspaceId && row.workspaceId !== workspaceId)) throw new Error("DSH 工作区与当前授权不匹配。");
        const profile = { host, gate, workspaceId, credential };
        profiles.set(key, profile);
        gate.signal.addEventListener("abort", () => { void drop(key, profile); }, { once: true });
        return profile;
      } catch {
        await Promise.allSettled([host?.close(), gate.close()]);
        throw new Error("无法启动已授权的 DSH 工作区。");
      }
    };
    const promise = open();
    opening.set(key, promise);
    try { return await promise; } finally { opening.delete(key); }
  }

  async function loginUrl(botId: string, threadId: string, target?: WorkModelTarget) {
    const row = sessions.current(botId, threadId);
    if (!row?.sessionId || row.engine !== "dsh") throw new Error("当前会话没有可查看的 DSH 工作。");
    const key = homeKey(row);
    const profile = target ? await profileFor(row, target) : profiles.get(key);
    if (!profile || !profile.gate.renew() || profile.workspaceId !== row.workspaceId ||
        sessions.current(botId, threadId)?.requestId !== row.requestId) throw new Error("工作授权已失效，请重新打开。");
    return profile.host.loginUrl(row.sessionId);
  }

  function forTurn(instance: ProviderInstance, selection: WorkTurnOptions): ProviderInstance {
    const { engine, target, turnId } = selection;
    const provider = providerFor[engine];
    const listeners = new Set<RuntimeEventListener>();
    let current: Running | undefined;
    const owned = (threadId: string) => current?.row.threadId === threadId &&
      active.get(threadKey(current.row.botId, threadId)) === current ? current : undefined;

    async function sendTurn(input: SendTurnInput) {
      const { botId, threadId } = input;
      if (closed || !botId || !instance.enabled || !provider || input.guestConfined || input.linkLimited ||
          target.instanceId !== instance.instanceId || (input.model && input.model !== target.model) || !activeTarget(target)) {
        throw new Error("当前会话没有使用此工作引擎或模型的权限。");
      }
      const workspace = workDirectory(selection.workspace ?? input.cwd);
      if (input.cwd && workspace !== workDirectory(input.cwd)) throw new Error("工作目录已变更，请重新确认。");
      const key = threadKey(botId, threadId);
      const live = active.get(key);
      if (live && live.row.turnId !== turnId) throw new Error("这个会话已有任务正在执行。");
      const previous = selection.reconnect ? sessions.current(botId, threadId) : undefined;
      if (selection.reconnect && (!previous || engine !== "dsh" || previous.engine !== engine ||
          previous.workspace !== workspace || previous.turnId !== turnId ||
          previous.instanceId !== target.instanceId || previous.model !== target.model)) {
        throw new Error("没有与当前工作区和模型相符的工作请求可供恢复。");
      }
      const { row, fresh } = previous ? { row: previous, fresh: false } : sessions.claim(
        { engine, turnId, workspace, botId, threadId, instanceId: target.instanceId, model: target.model },
        workDigest([input.text, input.images, input.videos, input.documents]), input.sessionReset,
      );
      if (live) {
        current = live;
        return live.start;
      }
      if (!fresh && (workFinished(row.phase) || engine !== "dsh" || !row.sessionId || row.phase === "preparing")) {
        throw new Error("该工作请求已记录，不会重复提交。");
      }
      const existing = !fresh && sessions.receipt(row.requestId);
      if (!fresh && selection.origin && !existing) throw new Error("缺少原工作授权，不能自动接管旧请求。");
      if (existing) {
        const origin = selection.origin?.();
        if (existing.stopping || !origin || origin.source.requestCancelled || origin.source.requestPending !== true ||
            workProof(row, origin, target) !== existing.proof) throw new Error("原工作授权已失效，无法重新接管。");
      }
      const remember = () => {
        const origin = selection.origin?.();
        if (!origin) return;
        const proof = workProof(row, origin, target);
        if (proof && !origin.source.requestCancelled && origin.source.requestPending === true) {
          sessions.record(row.requestId, origin.source.id, proof);
        }
      };

      let stopped = false, disposed = false;
      let host: DshHost | undefined, gate: ModelGateway | undefined, cli: ProviderInstance | undefined;
      let unsubscribe: (() => void) | undefined;
      let pollTimer: NodeJS.Timeout | undefined;
      const cards = new Map<string, Card>();
      const settled = new Set<string>();
      const sentFiles = new Set<string>();
      let delegated = !fresh;
      const activeChildren = new Map<string, string | undefined>();
      const reportedChildren = new Set<string>();
      const done = () => closed || disposed || workFinished(row.phase);
      const safe = (value: string) => {
        let text = value;
        for (const secret of [target.key, gate?.token]) if (secret) text = text.replaceAll(secret, "•••");
        return redactSecretsInText(text, botId);
      };
      const emit = (body: Body) => {
        const event: RuntimeEvent = {
          ...body, eventId: newEventId(), createdAt: new Date().toISOString(),
          threadId, turnId, provider, providerInstanceId: instance.instanceId,
        };
        options.publish(event);
        for (const listener of listeners) listener(event);
      };
      const release = async () => {
        if (disposed) return;
        disposed = true;
        if (active.get(key)?.row.requestId === row.requestId) active.delete(key);
        clearTimeout(pollTimer);
        unsubscribe?.();
        // DSH 的 Web 窗口和模型授权由 profile 管理，CLI 每轮都释放。
        if (engine !== "dsh") await Promise.allSettled([cli?.dispose(), gate?.close()]);
      };
      const resolveCard = (requestId: string, behavior: Decision["behavior"], source: "user" | "peer" | "unavailable") => {
        if (!cards.delete(requestId)) return;
        settled.add(requestId);
        emit({ type: "request.resolved", requestId, behavior, source });
      };
      const finish = (phase: "completed" | "failed" | "cancelled", body?: Body) => {
        if (done()) return;
        for (const id of cards.keys()) resolveCard(id, "deny", "unavailable");
        sessions.save(row, { phase });
        void release();
        emit(body ?? { type: "turn.completed", ok: phase === "completed", stopReason: phase === "cancelled" ? "interrupted" : null });
        sessions.acknowledge(row.requestId);
      };
      const revoked = () => {
        if (done()) return;
        const profile = profiles.get(homeKey(row));
        if (profile && profile.gate === gate) void drop(homeKey(row), profile);
        finish("failed", { type: "runtime.error", terminal: true, message: "本轮模型授权已失效。" });
      };
      const respond = async (id: string, decision: Decision): Promise<RequestOutcome> => {
        if (done() || stopped) return "unavailable";
        if (cli) return cli.adapter.respondToRequest(threadId, id, decision);
        const card = cards.get(id);
        const answer = decision.behavior === "answer" ? decision.message?.trim() : decision.behavior;
        if (!host || !row.sessionId || !card || card.answering || !answer ||
            (card.kind === "question") !== (decision.behavior === "answer")) return "unavailable";
        card.answering = true;
        try {
          const state = await host.status(row.sessionId, row.seq);
          if (done() || stopped || state.activeRequestId !== row.requestId ||
              !state.requests.some(r => r.id === card.id && r.kind === card.kind)) return "unavailable";
          await host.respond(row.sessionId, card.id, answer);
          if (done() || !cards.has(id)) return "unavailable";
          resolveCard(id, decision.behavior, "user");
          return decision.behavior === "allow" ? "allowed-once" : decision.behavior === "answer" ? "answered" : "rejected";
        } catch {
          return "unavailable";
        } finally {
          card.answering = false;
        }
      };
      const interrupt = async () => {
        if (done() || stopped) return;
        stopped = true;
        sessions.stopping(row.requestId, true);
        if (cli) return cli.adapter.interruptTurn(threadId);
        if (!host || !row.sessionId || row.phase === "preparing") return;
        try {
          const status = await host.status(row.sessionId, row.seq);
          if (!done() && status.activeRequestId === row.requestId && status.running) {
            await host.cancel(row.sessionId);
          } else if (!done() && status.outcomeRequestId !== row.requestId) {
            stopped = false;
            sessions.stopping(row.requestId, false);
            emit({ type: "runtime.notice", message: "此请求当前未执行，已保留原生队列。" });
          }
        } catch {
          stopped = false;
          if (!done()) sessions.stopping(row.requestId, false);
          throw new Error("无法确认当前执行的工作，未停止其他任务。");
        }
      };

      async function forwardFiles(ev: DshEvent) {
        const paths = reportedFiles(workspace, ev.files ?? []).filter(path => !sentFiles.has(path));
        if (!paths.length) return;
        if (options.onFiles) {
          try {
            await options.onFiles({ botId: row.botId, threadId, turnId, workspace, paths,
              ...(selection.grant ? { grant: selection.grant } : {}) });
          } catch {
            if (!done()) emit({ type: "runtime.notice", message: "成果文件未能附加，请在工作区查看。" });
          }
        } else {
          emit({ type: "item.completed", itemType: "assistant_text", itemId: "files-" + ev.seq, text: safe(fileLinks(paths)) });
        }
        for (const path of paths) sentFiles.add(path);
      }

      let usage: DshEvent["usage"];
      async function forward(ev: DshEvent) {
        const itemId = ev.callId ?? "step-" + ev.seq;
        const text = safe(ev.text);
        if (ev.usage) {
          usage = ev.usage;
          emit({ type: "thread.token-usage.updated", ...usage });
        }
        switch (ev.kind) {
          case "step/start":
            emit({ type: "turn.progress", activity: "tool", tool: "调用模型", itemId, detail: text.slice(0, 200) });
            break;
          case "assistant/message":
            if (text.trim()) {
              emit({ type: "item.completed", itemType: "assistant_text", itemId: "reply-" + ev.seq, text });
            }
            break;
          case "tool/call":
            emit({ type: "item.started", itemType: "tool", itemId, title: safe(ev.tool || "工作工具"), summary: text.slice(0, 200) });
            break;
          case "tool/result":
            emit({ type: "item.completed", itemType: "tool", itemId, ok: ev.ok !== false, output: text.slice(0, 8192) });
            break;
          case "subagent/start":
            if (ev.subagentId) {
              if (delegated) {
                activeChildren.set(ev.subagentId, undefined);
                reportedChildren.delete(ev.subagentId);
              }
              emit({ type: "subagent.started", agentId: ev.subagentId, parentItemId: itemId,
                description: text || "处理子任务", model: target.model });
            }
            break;
          case "subagent/end":
            if (ev.subagentId && !reportedChildren.has(ev.subagentId)) {
              activeChildren.delete(ev.subagentId);
              emit({ type: "subagent.completed", agentId: ev.subagentId, status: ev.ok === false ? "failed" : "done", output: text });
            }
            break;
          case "deliverables/presented":
          case "workspace/changes":
            emit({ type: "item.started", itemType: "tool", itemId,
              title: ev.kind === "workspace/changes" ? "工作区变更" : "工作成果" });
            emit({ type: "item.completed", itemType: "tool", itemId, ok: ev.ok !== false, output: text.slice(0, 8192) });
            if (ev.kind === "deliverables/presented" && ev.ok !== false && !stopped && activeTarget(target)) await forwardFiles(ev);
            break;
        }
      }

      // delivery=caller 的子任务把结果交给工具，不会产生发给父模型的 subagent-settled 消息。
      function syncChildren() {
        if (!activeChildren.size || !host?.delegationStatus || !row.sessionId) return;
        let batch;
        try {
          batch = host.delegationStatus(row.sessionId, row.requestId);
        } catch {
          // 分工记录可能暂时不可读，保持原生事件流畅通，下一轮重试。
          return;
        }
        if (!batch || batch.sessionId !== row.sessionId || batch.requestId !== row.requestId) return;
        const labels = { completed: "已完成", failed: "失败", cancelled: "已取消", interrupted: "已中断" };
        for (const { index, phase, childId, runId } of batch.tasks) {
          if (!childId || !runId || !activeChildren.has(childId)) continue;
          const boundRun = activeChildren.get(childId);
          if (boundRun && boundRun !== runId) continue;
          if (phase === "waiting" || phase === "starting" || phase === "running") {
            activeChildren.set(childId, runId);
            continue;
          }
          activeChildren.delete(childId);
          reportedChildren.add(childId);
          emit({ type: "subagent.completed", agentId: childId, status: phase === "completed" ? "done" : "failed",
            output: `子任务 ${index + 1} ${labels[phase]}` });
        }
      }

      function syncCards(state: DshStatus) {
        const requests = state.activeRequestId === row.requestId ? state.requests : [];
        for (const [id, card] of cards) {
          const live = requests.find(request => request.id === card.id && request.kind === card.kind);
          if (live?.approvalId) card.approvalId = live.approvalId;
          // Web 与 Bot 共享审批。只有本轮同一条审计记录能说明另一端实际作出的决定。
          const audit = card.kind === "approval" && card.approvalId && state.events.find(event =>
            event.kind === "approval/decided" && event.requestId === row.requestId && event.approvalId === card.approvalId);
          if (audit && typeof audit.ok === "boolean" && !card.answering) {
            resolveCard(id, audit.ok ? "allow" : "deny", "peer");
            continue;
          }
          if (card.answering || live) continue;
          resolveCard(id, card.kind === "question" ? "answer" : "deny", card.kind === "question" ? "peer" : "unavailable");
        }
        for (const request of requests) {
          const requestId = cardKey(row, request.id);
          if (settled.has(requestId) || cards.has(requestId)) continue;
          cards.set(requestId, { ...request });
          const approval = request.kind === "approval";
          emit({ type: "request.opened", requestId, requestType: approval ? "permission" : "question",
            tool: approval ? "执行 DSH 操作" : "请你回答 DSH 的问题", summary: safe(request.text), requiresExplicitApproval: approval });
        }
      }

      let failures = 0, idleReads = 0, queued = 0;
      async function poll() {
        if (!host || !row.sessionId || done()) return;
        try {
          if (gate?.signal.aborted || !activeTarget(target)) {
            revoked();
            return;
          }
          const state = await host.status(row.sessionId, row.seq);
          if (done()) return;
          let result = state.outcomeRequestId === row.requestId ? state.outcome : undefined;
          for (const ev of state.events) {
            if (ev.seq <= row.seq || ev.seq > state.cursor) continue;
            if (ev.requestId === row.requestId) {
              if (ev.kind === "turn/end") {
                result ??= ev.ok ? "completed" : ev.text === "cancelled" ? "cancelled" : "failed";
              }
              await forward(ev);
              if (done()) return;
            }
            const reply = ev.requestId === row.requestId && ev.kind === "assistant/message" && ev.text.trim();
            sessions.save(row, { seq: ev.seq, ...(reply ? { replySeq: ev.seq } : {}) });
          }
          if (state.cursor > row.seq) sessions.save(row, { seq: state.cursor });
          if (state.activeRequestId === row.requestId && row.phase !== "running") sessions.save(row, { phase: "running" });
          if (result) sessions.confirm(row.requestId, result);
          syncCards(state);
          syncChildren();
          if (result) {
            if (result === "completed" && !row.replySeq && state.outcomeRequestId === row.requestId && state.output) {
              emit({ type: "item.completed", itemType: "assistant_text", itemId: "reply-" + row.seq, text: safe(state.output) });
            }
            if (result === "failed") finish(result, { type: "runtime.error", terminal: true, message: "DSH 工作失败，请在原生会话中查看。" });
            else finish(result, { type: "turn.completed", ok: result === "completed",
              stopReason: result === "cancelled" ? "interrupted" : null, usage });
            return;
          }
          if (queued !== state.queued) {
            queued = state.queued;
            if (queued) emit({ type: "runtime.notice", message: `工作队列中有 ${queued} 项请求。` });
          }
          idleReads = state.running || state.queued || state.pendingInput.length || state.requests.length ? 0 : idleReads + 1;
          if (idleReads >= 20) {
            finish("failed", { type: "runtime.error", terminal: true, message: "未能确认该请求的执行结果，请在原生会话中核对。没有重复提交。" });
            return;
          }
          failures = 0;
        } catch {
          if (done()) return;
          if (++failures === 1) emit({ type: "runtime.notice", message: "工作连接中断，正在恢复进度。" });
          if (failures >= 8) {
            // 读取故障没有证明执行失败，保留持久身份以便随后只读恢复。
            await release();
            if (!closed) emit({ type: "runtime.error", terminal: true, message: "无法恢复工作连接，请打开原生会话核对任务状态。" });
            return;
          }
        }
        if (!done()) {
          pollTimer = setTimeout(() => { void poll(); }, Math.min(5000, (options.pollMs ?? 400) * (1 + failures)));
          pollTimer.unref();
        }
      }

      function cliEvent(event: RuntimeEvent) {
        if (done() || event.threadId !== threadId || event.provider !== provider) return;
        // 原始会话 ID 只存在工作表中，不能覆盖聊天引擎保存的续接游标。
        const { raw: _raw, ...body } = event;
        if (body.type === "session.started") {
          if (body.sessionId) sessions.save(row, { sessionId: body.sessionId });
          emit({ ...body, sessionId: null, model: target.model });
        } else if (body.type === "turn.completed") {
          finish(body.ok ? "completed" : body.stopReason === "interrupted" ? "cancelled" : "failed", body);
        } else if (body.type === "runtime.error" && body.terminal || body.type === "cap.exhausted") {
          finish("failed", body);
        } else if (body.type === "session.exited") {
          finish(stopped ? "cancelled" : "failed", body);
        } else {
          if (body.type === "turn.started") sessions.save(row, { phase: "running" });
          emit(body);
        }
      }

      async function start(): Promise<TurnStartResult> {
        try {
          if (fresh) await input.engineAdmission?.("process");
          if (done() || stopped) throw new Error("任务已停止。");
          if (engine === "dsh") {
            const profile = await profileFor(row, target);
            host = profile.host;
            gate = profile.gate;
            if (done() || stopped) throw new Error("任务已停止。");
            if (!row.sessionId) {
              const session = await host.create({ model: gate.model });
              if (done() || !session.sessionId || session.workspaceId !== profile.workspaceId) throw new Error("工作区已变更。");
              sessions.save(row, session);
            }
            const sessionId = row.sessionId!;
            if (stopped || done() || row.workspaceId !== profile.workspaceId) throw new Error("工作会话不可用。");
            if (fresh) remember();
            emit({ type: "session.started", sessionId: null, model: target.model });
            emit({ type: "turn.started" });
            if (fresh) {
              const delegation = selection.claimDelegation?.();
              delegated = !!delegation;
              sessions.save(row, { phase: "submitted" });
              try {
                await host.prompt({ sessionId, requestId: row.requestId, text: input.text, model: gate.model, ...(delegation ? { delegation } : {}) });
                if (!done()) sessions.save(row, { phase: "accepted" });
              } catch {
                if (!done()) emit({ type: "runtime.notice", message: "尚未收到提交回执，正在核对原请求。" });
              }
            }
            void poll();
          } else {
            const runtime = await options.runtime(engine);
            if (runtime.id !== engine || stopped || done()) throw new Error("工作环境不可用。");
            gate = await gateway({ engine, target });
            if (done() || stopped) throw new Error("任务已停止。");
            cli = await (options.cli ?? createWorkCli)({
              engine, home: home(row), workspace, cli: runtime.command, cliArgs: runtime.args, nodeBin: runtime.node,
              botId: row.botId, threadId, model: gate.model, modelToken: gate.token,
              modelBaseUrl: engine === "claude" ? gate.url : gate.baseUrl,
              instanceId: row.instanceId,
            });
            if (done() || stopped || gate.signal.aborted || !activeTarget(target)) throw new Error("任务已停止。");
            unsubscribe = cli.adapter.onEvent(cliEvent);
            gate.signal.addEventListener("abort", revoked, { once: true });
            sessions.save(row, { workspaceId: workDigest([row.hostId, workspace]), phase: "submitted" });
            remember();
            await cli.adapter.sendTurn({ ...input, cwd: workspace, model: gate.model, startupRecovery: false, engineAdmission: undefined,
              resumeCursor: row.sessionId ?? undefined, sessionReset: !row.sessionId });
            if (!done() && row.phase === "submitted") sessions.save(row, { phase: "accepted" });
          }
          return { turnId };
        } catch {
          if (!done() && fresh) sessions.save(row, { phase: stopped ? "cancelled" : "failed" });
          await release();
          throw new Error(stopped ? "工作已停止。" : "工作引擎未能启动，请检查安装状态、模型渠道和工作目录。");
        }
      }
      current = {
        row, start: Promise.resolve().then(start), interrupt, respond, release,
        enginePid: () => cli?.adapter.enginePid?.(threadId),
      };
      active.set(key, current);
      return current.start;
    }

    const adapter: ProviderAdapter = {
      provider, capabilities: { sessionModelSwitch: "unsupported", engineAdmission: true },
      sendTurn,
      async interruptTurn(threadId, id) {
        if (!id || id === turnId) await owned(threadId)?.interrupt();
      },
      async respondToRequest(threadId, id, decision) {
        return owned(threadId)?.respond(id, decision) ?? "unavailable";
      },
      hasSession: threadId => !!owned(threadId),
      enginePid: threadId => owned(threadId)?.enginePid(),
      async stopAll() { if (current) await current.interrupt(); },
      onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    };
    return { ...instance, driverKind: provider, adapter, dispose: adapter.stopAll };
  }

  async function close() {
    if (closed) return;
    closed = true;
    const runs = [...active.values()];
    await Promise.allSettled(runs.map(run => run.start));
    await Promise.allSettled(runs.map(run => run.release()));
    await Promise.allSettled([...opening.values()]);
    await Promise.allSettled([...profiles].map(([key, profile]) => drop(key, profile)));
    sessions.close();
  }

  function progress(row: WorkSession) {
    if (row.engine !== "dsh" || !row.sessionId) return;
    const profile = profiles.get(homeKey(row));
    const state = profile
      ? profile.host.delegationStatus?.(row.sessionId, row.requestId)
      : readDelegationProgress(home(row), row.sessionId, row.requestId);
    if (!state || state.requestId !== row.requestId || state.sessionId !== row.sessionId) return;
    return { phase: state.phase, concurrency: state.concurrency, tasks: state.tasks };
  }
  function recover(host: WorkRecoveryHost) {
    if (closed || active.size || profiles.size || opening.size) return { checked: 0, errors: 0 };
    return recoverWork(sessions, host);
  }
  function tracks(botId: string, threadId: string) {
    const run = active.get(threadKey(botId, threadId));
    return !!run && !!sessions.receipt(run.row.requestId);
  }
  return { forTurn, loginUrl, current: (botId: string, threadId: string) => sessions.current(botId, threadId), progress, recover, tracks, close };
}
