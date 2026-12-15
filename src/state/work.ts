import { api } from "./api";

export const workEngineNames = { dsh: "DSH", codex: "Codex", claude: "Claude Code" } as const;
export type WorkEngineId = keyof typeof workEngineNames;
export type WorkMode = "chat" | "auto" | "work";

export type WorkEngineStatus = { id: WorkEngineId; version: string; installed: boolean; installing: boolean };
export type WorkPreferences = { mode: WorkMode; engine: WorkEngineId; workspace: string; confirmed: boolean };
export type WorkThread = WorkPreferences & {
  host: string;
  current?: { engine: WorkEngineId; phase: string; sessionId: string | null; model: string };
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

function thread(result: WorkThread): WorkThread {
  if (!isEngine(result?.engine) || !["chat", "auto", "work"].includes(result.mode)
    || typeof result.workspace !== "string" || typeof result.confirmed !== "boolean"
    || typeof result.host !== "string" || !result.host.trim()) {
    throw new Error("无法读取工作区设置。");
  }
  return result;
}

export async function getWorkThread(botId: string, threadId: string, signal?: AbortSignal, background = false) {
  return thread(await api<WorkThread>(threadPath(botId, threadId), { signal, background, timeoutMs: 15_000 }));
}

export async function saveWorkThread(botId: string, threadId: string, { mode, engine, workspace, confirmed }: WorkPreferences) {
  return thread(await api<WorkThread>(threadPath(botId, threadId), {
    method: "PATCH", body: JSON.stringify({ mode, engine, workspace, confirmed }), timeoutMs: 30_000,
  }));
}
