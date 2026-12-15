import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { createWorkComputer } from "../computer/index.ts";
import { createBundleBridge } from "../bundles/bridge.ts";
import { delegationPrompt, prepareDelegation } from "../delegation/bridge.ts";
import { watchInteractions } from "./interactions.ts";
import { object, pendingApprovals, projectHistory, recordSeq } from "./projection.ts";
import type { DshHost, DshHostOptions } from "./types.ts";

export type { DshEvent, DshHost, DshHostOptions, DshStatus } from "./types.ts";

const provider = "deepseek-bot-bridge";

function required(value: unknown, name: string, max = 256): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || value.length > max) {
    throw new Error("Invalid DSH " + name);
  }
  return value;
}

function validate(options: DshHostOptions): void {
  for (const path of [options.nodeBin, options.dshBin, options.home, options.workspace]) {
    if (!isAbsolute(path)) throw new Error("DSH paths must be absolute");
  }
  if (resolve(options.home) === resolve(options.workspace)) throw new Error("DSH requires an independent home");
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}(?:\/[a-zA-Z0-9_/-]*)?$/.test(options.modelBaseUrl)) {
    throw new Error("DSH requires a loopback model gateway");
  }
  const url = new URL(options.modelBaseUrl);
  if (!url.port || url.port === "0") throw new Error("Invalid DSH model port");
  required(options.modelToken, "model authorization", 4096);
}

function environment(options: DshHostOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    DSH_HOME: options.home,
    DSH_AGENTS_HOME: join(options.home, ".agents"),
    DSH_TELEMETRY_DISABLED: "1",
    DO_NOT_TRACK: "1",
    PATH: [dirname(options.nodeBin), resolve(dirname(options.dshBin), "../../../.bin"), process.env.PATH]
      .filter(Boolean).join(delimiter),
  };
  for (const name of ["HOME", "USERPROFILE", "TMP", "TEMP", "TMPDIR", "SystemRoot", "WINDIR", "ComSpec", "LANG", "LC_ALL"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  if (options.protocol === "openai") env.DSB_MODEL_TOKEN = options.modelToken;
  else {
    env.DEEPSEEK_API_KEY = options.modelToken;
    env.DEEPSEEK_BASE_URL = options.modelBaseUrl;
    env.DEEPSEEK_SEARCH_BASE_URL = options.modelBaseUrl;
  }
  return env;
}

function validateLogin(value: string): URL {
  const url = URL.parse(value);
  if (!url || url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username
    || url.password || url.pathname !== "/" || url.hash || url.searchParams.size !== 1 || !url.searchParams.get("token")) {
    throw new Error("Invalid DSH loopback login");
  }
  return url;
}

function waitForLogin(child: ChildProcess, signal: AbortSignal): Promise<URL> {
  return new Promise((resolveLogin, reject) => {
    let buffer = "";
    const stopped = () => reject(new Error("DSH Web failed to start (exit " + (child.exitCode ?? "unknown") + ")"));
    const startup = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
    startup.addEventListener("abort", stopped, { once: true });
    const lines = (chunk: string) => {
      buffer = (buffer + chunk).slice(-16_384);
      const match = /^dsh web: (https?:\/\/\S+)\r?\n/m.exec(buffer);
      if (!match) return;
      child.stdout?.off("data", lines);
      startup.removeEventListener("abort", stopped);
      try { resolveLogin(validateLogin(match[1])); } catch (error) { reject(error); }
    };
    child.stdout?.setEncoding("utf8").on("data", lines);
    child.stderr?.resume();
    if (startup.aborted) stopped();
  });
}

export function createDshHost(input: DshHostOptions): DshHost {
  const options = { ...input };
  validate(options);
  const computer = createWorkComputer(options);
  const bundles = createBundleBridge(options);
  const lifetime = new AbortController();
  const sessions = new Set<string>();
  const chosen = new Map<string, string>();
  const inFlight = new Map<string, Promise<{ accepted: true }>>();
  let workspace = resolve(options.workspace);
  let workspaceId = "";
  let login: URL | undefined;
  let cookie = "";
  let child: ChildProcess | undefined;
  let exited: Promise<void> | undefined;
  let bridge: Awaited<ReturnType<typeof watchInteractions>> | undefined;
  let startup: Promise<{ workspaceId: string }> | undefined;
  let shutdown: Promise<void> | undefined;
  let patchPath: string | undefined;
  let delegationBridge: ReturnType<typeof prepareDelegation> | undefined;

  function redact(value: string): string {
    let result = value;
    for (const secret of [options.modelToken, login?.searchParams.get("token"), cookie.split("=").slice(1).join("=")]) {
      if (secret) result = result.replaceAll(secret, "[redacted]");
    }
    return result.replace(/([?&]token=)[^&#\s]*/giu, "$1[redacted]");
  }

  async function authenticate(): Promise<string> {
    if (!login) throw new Error("DSH Web unavailable");
    const response = await fetch(login, {
      redirect: "manual", signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]),
    }).catch(() => { throw new Error("DSH Web login failed"); });
    const session = response.headers.get("set-cookie")?.split(";", 1)[0];
    await response.body?.cancel();
    if (response.status !== 303 || !session) throw new Error("DSH Web refused login");
    cookie = session;
    return session;
  }

  async function rpc(method: string, request: object): Promise<Record<string, unknown>> {
    if (!login || lifetime.signal.aborted) throw new Error("DSH Web unavailable");
    const response = await fetch(login.origin + "/api/" + method, {
      method: "POST", headers: { cookie, "content-type": "application/json" }, redirect: "error",
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]),
      body: JSON.stringify({ type: "client-request", rpcId: randomUUID(), method, payload: { args: { request } } }),
    }).catch(() => { throw new Error("DSH transport failed for " + method); });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("DSH " + method + " HTTP " + response.status);
    }
    const envelope = object(await response.json().catch(() => undefined));
    const result = object(envelope.result);
    if (result.ok !== true) {
      const code = object(result.error).code;
      const safe = typeof code === "string" && /^[a-zA-Z0-9/_-]{1,80}$/.test(code) ? code : "unknown";
      throw new Error("DSH " + method + " failed (" + safe + ")");
    }
    return object(result.value);
  }

  async function launch() {
    workspace = await realpath(workspace);
    if (!(await stat(workspace)).isDirectory()) throw new Error("DSH workspace must be a directory");
    await mkdir(options.home, { mode: 0o700, recursive: true });
    options.home = await realpath(options.home);
    if (workspace === options.home) throw new Error("DSH requires an independent home");
    const args = [options.dshBin, "--profile", "web"];
    const patch: object[] = [];
    const compatible = options.protocol === "openai";
    if (compatible || (options.model && !["deepseek-flash", "deepseek-v4-pro"].includes(options.model))) {
      const model = required(options.model, "model");
      patch.push(
        compatible
          ? { id: "llm-pi-ai", config: { providers: { [provider]: {
            displayName: "DeepSeek Bot", api: "openai-completions", apiKeyEnv: "DSB_MODEL_TOKEN",
            baseURL: options.modelBaseUrl, models: [{ id: model, contextWindow: 128_000, maxTokens: 8_192 }],
          } } } }
          : { id: "llm-deepseek", config: { models: [{ id: model }] } },
        { id: "agent-default-model", config: { provider: compatible ? provider : "deepseek-official", model } },
      );
    }
    delegationBridge = prepareDelegation(options.home);
    patch.push(...delegationBridge.patch, ...await computer.patch());
    patch.push(...await bundles.patch());
    args[0] = bundles.launcher();
    if (patch.length) {
      patchPath = join(options.home, "bot-" + randomUUID() + ".patch.yml");
      await writeFile(patchPath, JSON.stringify(patch), { flag: "wx", mode: 0o600 });
      args.push("--patch", patchPath);
    }
    args.push("--host", "127.0.0.1", "--port", "0", "--no-open");
    lifetime.signal.throwIfAborted();
    const processChild = spawn(options.nodeBin, args, {
      cwd: workspace, env: environment(options), windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child = processChild;
    exited = new Promise<void>(finish => {
      const stop = () => { lifetime.abort(); finish(); };
      processChild.once("error", stop);
      processChild.once("close", stop);
    });
    login = await waitForLogin(processChild, lifetime.signal);
    await authenticate();
    const result = await rpc("workspace/create", { path: workspace });
    const registered = object(result.workspace);
    workspaceId = required(registered.workspaceId, "workspace identity");
    if (typeof registered.path !== "string" || await realpath(registered.path) !== workspace
        || !Array.isArray(registered.sessionIds)) throw new Error("Unexpected DSH workspace");
    for (const id of registered.sessionIds) sessions.add(required(id, "session identity"));
    await computer.attach(processChild, workspaceId, workspace, sessions);
    bundles.attach(processChild, workspaceId, workspace, sessions);
    bridge = await watchInteractions({
      origin: login.origin, cookie, owned: id => sessions.has(id), signal: lifetime.signal, refreshCookie: authenticate,
    });
    return { workspaceId };
  }

  async function start() {
    if (lifetime.signal.aborted) throw new Error("DSH host is closed");
    startup ??= launch().catch(async error => {
      await dispose();
      throw error;
    });
    return startup;
  }

  async function dispose() {
    lifetime.abort();
    bridge?.close();
    if (child && exited && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child?.kill("SIGKILL"), 7_000);
      try { await exited; } finally { clearTimeout(timer); }
    }
    await computer.close();
    await bundles.close();
    delegationBridge?.close();
    delegationBridge = undefined;
    if (patchPath) await rm(patchPath, { force: true });
    sessions.clear();
    chosen.clear();
    login = undefined;
    cookie = "";
  }

  async function requireSession(id: string) {
    await start();
    if (!bridge || !sessions.has(id)) throw new Error("Session outside selected DSH workspace");
    return bridge;
  }

  async function selectModel(sessionId: string, model: string | undefined) {
    if (!model || chosen.get(sessionId) === model) return;
    if (options.model && model !== options.model) throw new Error("DSH model outside gateway grant");
    await rpc("session/selectModel", {
      sessionId, model: required(model, "model"), provider: options.protocol === "openai" ? provider : "deepseek-official",
    });
    chosen.set(sessionId, model);
  }

  return {
    start,
    async create({ title, sessionId: requested, model } = {}) {
      await start();
      if (requested && sessions.has(requested)) return { sessionId: requested, workspaceId };
      if (requested !== undefined) required(requested, "session identity");
      const created = await rpc("session/create", { workspaceId, sessionId: requested });
      const sessionId = required(created.sessionId, "session identity");
      if (requested && requested !== sessionId) throw new Error("DSH refused requested session identity");
      sessions.add(sessionId);
      if (title) await rpc("session/rename", { sessionId, title: required(title, "title", 120) });
      await selectModel(sessionId, model ?? options.model);
      return { sessionId, workspaceId };
    },
    delegationStatus(sessionId, requestId) {
      return sessions.has(sessionId) ? delegationBridge?.status(sessionId, requestId) : undefined;
    },
    async prompt({ sessionId, requestId, text, model, delegation }) {
      await requireSession(sessionId);
      required(requestId, "request identity");
      required(text, "prompt", 100_000);
      const prompt = delegation ? required(delegationPrompt(text, delegation), "prompt", 100_000) : text;
      const key = JSON.stringify([sessionId, requestId]);
      const running = inFlight.get(key);
      if (running) return running;
      const submission = (async () => {
        await selectModel(sessionId, model ?? options.model);
        if (delegation) {
          if (!delegationBridge) throw new Error("工作引擎未就绪，无法分工。");
          delegationBridge.grant(sessionId, requestId, delegation);
        }
        const receipt = await rpc("session/prompt", {
          sessionId, requestId, mode: "queue", content: [{ type: "text", text: prompt }],
        });
        if (receipt.accepted !== true) throw new Error("DSH prompt was not accepted");
        return { accepted: true } as const;
      })();
      inFlight.set(key, submission);
      try { return await submission; } finally { inFlight.delete(key); }
    },
    async status(sessionId, afterSeq = -1) {
      const stream = await requireSession(sessionId);
      if (!Number.isSafeInteger(afterSeq) || afterSeq < -1) throw new Error("Invalid DSH cursor");
      const snapshot = await stream.follow(sessionId);
      let { records, hasMore } = snapshot;
      while (hasMore) {
        if (!records.length) throw new Error("Incomplete DSH history");
        const beforeSeq = recordSeq(records[0]);
        if (beforeSeq <= afterSeq + 1 && records.some(row => object(object(row).event).type === "turn/start")) break;
        const page = await rpc("session/page", {
          address: { kind: "session", sessionId }, throughSeq: snapshot.cursor, beforeSeq, maxMessages: 64,
        });
        if (!Array.isArray(page.records) || !page.records.length || recordSeq(page.records[0]) >= beforeSeq) {
          throw new Error("Incomplete DSH history");
        }
        records = [...page.records, ...records];
        hasMore = page.hasMore === true;
      }
      const state = await rpc("session/state", { sessionId });
      const approvals = pendingApprovals(records);
      const requests = stream.requests(sessionId).map(({ callId, ...item }) => {
        const approvalId = callId && approvals.get(callId);
        return { ...item, text: redact(item.text), ...(approvalId ? { approvalId: redact(approvalId) } : {}) };
      });
      const pendingInput = [...new Set([
        ...(Array.isArray(state.pendingInput) ? state.pendingInput.filter(value => typeof value === "string") : []),
        ...requests.map(item => item.kind),
      ])];
      const active = state.active === true;
      const running = state.running === true;
      const queued = Array.isArray(state.queue) ? state.queue.length : 0;
      const result = projectHistory(records, afterSeq, workspace, redact);
      if (running || queued || pendingInput.length || state.cursor !== snapshot.cursor) {
        delete result.outcome;
        delete result.outcomeRequestId;
        delete result.output;
      }
      return { cursor: snapshot.cursor, active, running, queued, pendingInput, requests, ...result };
    },
    async respond(sessionId, id, answer) {
      await (await requireSession(sessionId)).respond(sessionId, id, answer);
    },
    async cancel(sessionId) {
      await requireSession(sessionId);
      await rpc("session/cancel", { sessionId });
    },
    async loginUrl(sessionId) {
      await requireSession(sessionId);
      if (!login) throw new Error("DSH Web unavailable");
      return login.href;
    },
    async close() {
      lifetime.abort();
      shutdown ??= (async () => {
        await startup?.catch(() => undefined);
        await dispose();
      })();
      await shutdown;
    },
  };
}
