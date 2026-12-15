import { api } from "./api";

export const workEngineNames = { dsh: "DSH", codex: "Codex", claude: "Claude Code" } as const;
export type WorkEngineId = keyof typeof workEngineNames;
export type WorkMode = "chat" | "auto" | "work";

export type WorkEngineStatus = { id: WorkEngineId; version: string; installed: boolean; installing: boolean };
export type WorkDelegation = { count: number; concurrency: number };
type DelegationPhase = "running" | "completed" | "cancelled" | "failed" | "interrupted";
export type WorkProgress = {
  phase: DelegationPhase;
  concurrency: number;
  tasks: Array<{ index: number; phase: DelegationPhase | "waiting" | "starting"; childId?: string; runId?: string }>;
};
export type WorkPreferences = { mode: WorkMode; engine: WorkEngineId; workspace: string; confirmed: boolean; delegation?: WorkDelegation };
export type WorkThread = WorkPreferences & {
  host: string;
  current?: { engine: WorkEngineId; phase: string; sessionId: string | null; model: string; delegation?: WorkProgress };
};

const isEngine = (id: unknown): id is WorkEngineId => typeof id === "string" && Object.hasOwn(workEngineNames, id);
const root = "/api/work/engines";
const threadPath = (botId: string, threadId: string) =>
  `/api/work/bots/${encodeURIComponent(botId)}/threads/${encodeURIComponent(threadId)}`;

async function engines(path: string, init: Parameters<typeof api>[1]) {
  const result = await api<{ engines: WorkEngineStatus[] }>(path, init);
  if (!Array.isArray(result?.engines) || !result.engines.length || result.engines.some((engine) =>
    !isEngine(engine?.id) || typeof engine.version !== "string" || typeof engine.installed !== "boolean" || typeof engine.installing !== "boolean"
  ) || new Set(result.engines.map(({ id }) => id)).size !== result.engines.length) {
    throw new Error("无法读取工作引擎状态。");
  }
  return result;
}

export const getWorkEngines = (signal?: AbortSignal) => engines(root, { signal, timeoutMs: 20_000 });
export const installWorkEngine = (id: WorkEngineId) =>
  engines(`${root}/${id}/install`, { method: "POST", body: "{}", timeoutMs: 15 * 60_000 });
export const cancelWorkEngineInstall = (id: WorkEngineId) =>
  engines(`${root}/${id}/cancel`, { method: "POST", body: "{}", timeoutMs: 30_000 });

export function validDelegation(value: WorkDelegation) {
  return Number.isSafeInteger(value?.count) && value.count >= 4 && value.count <= 128
    && Number.isSafeInteger(value.concurrency) && value.concurrency >= 1 && value.concurrency <= value.count;
}

function validProgress(value: WorkProgress) {
  const phases = ["running", "completed", "cancelled", "failed", "interrupted"];
  return phases.includes(value?.phase) && Number.isSafeInteger(value.concurrency) && value.concurrency > 0 && value.concurrency <= 128
    && Array.isArray(value.tasks) && value.tasks.length <= 128
    && value.tasks.every((task) => Number.isSafeInteger(task?.index) && task.index >= 0 && task.index <= 128
      && (task.phase === "waiting" || task.phase === "starting" || phases.includes(task.phase)))
    && new Set(value.tasks.map((task) => task.index)).size === value.tasks.length;
}

function thread(result: WorkThread): WorkThread {
  if (!isEngine(result?.engine) || !["chat", "auto", "work"].includes(result.mode)
    || typeof result.workspace !== "string" || typeof result.confirmed !== "boolean"
    || typeof result.host !== "string" || !result.host.trim()
    || (result.delegation !== undefined && !validDelegation(result.delegation))
    || (result.current?.delegation !== undefined && !validProgress(result.current.delegation))) {
    throw new Error("无法读取工作区设置。");
  }
  return result;
}

export async function getWorkThread(botId: string, threadId: string, signal?: AbortSignal, background = false) {
  return thread(await api<WorkThread>(threadPath(botId, threadId), { signal, background, timeoutMs: 15_000 }));
}

export async function saveWorkThread(botId: string, threadId: string, { mode, engine, workspace, confirmed, delegation }: WorkPreferences) {
  if (delegation !== undefined && (mode !== "work" || engine !== "dsh" || !confirmed || !validDelegation(delegation))) {
    throw new Error("请确认 DSH 工作模式并检查分工人数。");
  }
  const once = delegation && { count: delegation.count, concurrency: delegation.concurrency };
  return thread(await api<WorkThread>(threadPath(botId, threadId), {
    method: "PATCH", body: JSON.stringify({ mode, engine, workspace, confirmed, delegation: once }), timeoutMs: 30_000,
  }));
}
