import type { ConfigStatus, InstanceInfo, ModelSelection } from "../../state/store";
import { isEffortLevel } from "../../../shared/wire";
import { DeepSeekBalanceError, fetchDeepSeekBalance } from "../../../shared/deepseek/balance";
import { DeepSeekMessageError } from "../../../shared/deepseek/messages";
import { DeepSeekFileError } from "../../../shared/deepseek/files";
import { DeepSeekSpeechError } from "../../../shared/deepseek/speech";
import { DEFAULT_DEEPSEEK_VOICE } from "../../../shared/deepseek-voice";
import { DeepSeekModelsError, fallbackDeepSeekModels, fetchDeepSeekModels, type DeepSeekModel } from "../../../shared/deepseek/models";
import { customChat, customInstance, customModels, customServer } from "./compatible";
import { mediaRequest } from "./media";
import { officialChat, officialInstance, officialProblem, transcript, type Directory } from "./official";
import { channelStorage, emptyChannels, exposed, type Channels, type Vendor } from "./storage";
import { cancelled, json, ModelProblem, NETWORK, object, OFFICIAL, type PageChat, type PageOptions } from "./types";

export type { PageChat, PageAttachment, PageOptions } from "./types";
export type PageModels = ReturnType<typeof createPageModels>;

const offline = (): Directory => ({ models: fallbackDeepSeekModels(), confirmed: false });
const revision = (key: string) => key ? crypto.randomUUID().replaceAll("-", "") : undefined;
const changed = () => new ModelProblem("模型渠道已变化，请核对后重试。", 409, "changed");

function problem(error: unknown) {
  if (error instanceof ModelProblem || error instanceof DeepSeekBalanceError) return error;
  if (error instanceof DeepSeekMessageError) return officialProblem(error);
  if (error instanceof DeepSeekSpeechError || error instanceof DeepSeekModelsError || error instanceof DeepSeekFileError) {
    return new ModelProblem(error.message.includes("无法连接") ? NETWORK : error.message, error.status);
  }
  return new ModelProblem(NETWORK, 502);
}

export function createPageModels(options: PageOptions) {
  const vault = channelStorage(options.storage);
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const life = new AbortController();
  let account = new AbortController();
  let state = vault.initial();
  let accountVersion = revision(state.official);
  let directory = offline();
  let verified: { key: string; models: DeepSeekModel[]; at: number } | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  function discardPreview() {
    clearTimeout(expiry);
    verified = undefined;
  }
  let catalogRequest: Promise<void> | undefined;
  let balanceRequest: ReturnType<typeof fetchDeepSeekBalance> | undefined;
  const active = new Map<string, AbortController>();
  const vendorVersions = new Map<string, string>();
  function credentialVersion(instanceId: string) {
    if (instanceId === OFFICIAL) return accountVersion;
    if (!state.vendors.some(item => item.id === instanceId)) return;
    let version = vendorVersions.get(instanceId);
    if (!version) {
      version = crypto.randomUUID();
      vendorVersions.set(instanceId, version);
    }
    return version;
  }
  const keys = () => [state.official, ...state.vendors.map(row => row.key)].filter(Boolean);
  const secret = (text: string) => keys().some(key => exposed(text, key));
  const redact = (text: string) => keys().reduce((safe, key) => safe.replaceAll(key, "〔已隐藏密钥〕"), text);

  function instances(): InstanceInfo[] {
    return [officialInstance(directory, Boolean(state.official)), ...state.vendors.map(customInstance)];
  }

  function selection(): ModelSelection {
    if (state.selection) return { ...state.selection };
    const list = instances();
    const selected = list.find(entry => entry.snapshot.authenticated && entry.models.default) ?? list[0];
    return { instanceId: selected.instanceId, model: selected.models.default };
  }

  function config(): Partial<ConfigStatus> {
    const configured = !!state.official;
    return {
      deepseek: { configured, ...(accountVersion ? { revision: accountVersion } : {}) },
      tts: { configured, ready: configured, provider: "deepseek", voice: DEFAULT_DEEPSEEK_VOICE, ...state.tts },
    };
  }

  function apply(next: Channels) {
    const previous = state;
    state = next;
    if (previous.official !== state.official) {
      const old = account;
      account = new AbortController();
      accountVersion = revision(state.official);
      catalogRequest = undefined;
      balanceRequest = undefined;
      directory = verified?.key === state.official && Date.now() - verified.at < 60_000
        ? { confirmed: true, models: verified.models } : offline();
      discardPreview();
      old.abort();
    }
    for (const item of previous.vendors) {
      const replacement = state.vendors.find(v => v.id === item.id);
      if (!replacement || replacement.url !== item.url || replacement.key !== item.key ||
          JSON.stringify(replacement.managed) !== JSON.stringify(item.managed) ||
          JSON.stringify(replacement.models) !== JSON.stringify(item.models)) vendorVersions.delete(item.id);
      if (!replacement || replacement.url !== item.url || replacement.key !== item.key) {
        active.get(item.id)?.abort();
        active.delete(item.id);
      }
    }
    options.changed();
  }

  const unwatch = vault.watch(apply);
  function clear() {
    unwatch();
    life.abort();
    account.abort();
    for (const request of active.values()) request.abort();
    active.clear();
    vendorVersions.clear();
    state = emptyChannels();
    accountVersion = undefined;
    catalogRequest = undefined;
    balanceRequest = undefined;
    discardPreview();
    vault.release();
    directory = offline();
  }

  function refreshOfficial() {
    const key = state.official;
    if (!key || life.signal.aborted) return;
    if (catalogRequest) return catalogRequest;
    const signal = account.signal;
    const pending = fetchDeepSeekModels({ key, signal, fetcher }).then(models => {
      if (!signal.aborted) directory = { models, confirmed: true };
    }).catch((error: unknown) => {
      const status = problem(error).status;
      if (!signal.aborted) directory = {
        ...directory, unreadable: status === 401 || status === 403 ? "signedOut" : status === 504 ? "timedOut" : "failed",
      };
    }).finally(() => { if (catalogRequest === pending) catalogRequest = undefined; });
    return catalogRequest = pending;
  }

  async function testKey(body: Record<string, unknown>, signal: AbortSignal) {
    try {
      if (body.provider === "deepseek") {
        const key = typeof body.key === "string" ? body.key.trim() : state.official;
        if (!key || key.length > 512) return json({ ok: false, reason: "rejected" });
        const models = await fetchDeepSeekModels({ key, signal, fetcher });
        signal.throwIfAborted();
        if (key === state.official) directory = { models, confirmed: true };
        else {
          discardPreview();
          verified = { key, models, at: Date.now() };
          expiry = setTimeout(discardPreview, 60_000);
        }
        return json({ ok: true, models: models.map(row => row.id) });
      }
      if (body.provider === "openaiCompat") {
        const vendor = customServer(body, state.official);
        const modelList = await customModels(vendor, fetcher, signal);
        return json({ ok: true, models: modelList.map(row => row.id).filter(value => !secret(value)) });
      }
      throw new ModelProblem("网页支持官方渠道和自定义模型。");
    } catch (error) {
      signal.throwIfAborted();
      const failure = problem(error);
      if (failure.status === 400 || failure.status === 409) throw failure;
      const rejected = failure.status === 401 || failure.status === 403;
      return json({ ok: false, reason: rejected ? "rejected" : "unreachable", status: failure.status, error: failure.message });
    }
  }

  function updateSettings(body: Record<string, unknown>) {
    if (!["deepseek", "defaultModelSelection", "tts"].some(name => Object.hasOwn(body, name))) return;
    const next = { ...state };
    if (body.deepseek !== undefined) {
      const key = object(body.deepseek).key;
      if (typeof key !== "string") throw new ModelProblem("请检查官方密钥。");
      next.official = key.trim();
    }
    if (body.defaultModelSelection !== undefined) {
      const { instanceId, model, effort, webSearch } = object(body.defaultModelSelection);
      if (typeof instanceId !== "string" || typeof model !== "string" || !model.trim() ||
          (instanceId !== OFFICIAL && !state.vendors.some(item => item.id === instanceId))) {
        throw new ModelProblem("请检查默认模型。");
      }
      next.selection = { instanceId, model, ...(instanceId === OFFICIAL && isEffortLevel(effort) ? { effort } : {}),
        ...(instanceId === OFFICIAL && webSearch === true ? { webSearch } : {}) };
    }
    if (body.tts !== undefined) {
      const { provider, ...speech } = object(body.tts);
      if (provider && provider !== "deepseek") throw new ModelProblem("该语音提供方需要配对个人自托管服务。", 409);
      next.tts = { ...state.tts, ...speech };
    }
    apply(vault.write(next));
    return json(config());
  }

  async function saveVendor(body: Record<string, unknown>, signal: AbortSignal, previous?: Vendor) {
    const before = state;
    const row = customServer(body, state.official, previous);
    if (state.vendors.some(item => item.id !== row.id && exposed(row.url, item.key))) {
      throw new ModelProblem("自定义厂商地址中不得包含其他渠道的密钥。");
    }
    let warning: string | undefined;
    if (!row.managed.length && (!previous || row.key !== previous.key || row.url !== previous.url || body.models !== undefined ||
        !Object.keys(body).length)) {
      try { row.models = await customModels(row, fetcher, signal); }
      catch (error) {
        signal.throwIfAborted();
        warning = problem(error).message;
      }
    }
    signal.throwIfAborted();
    if (before !== state) throw changed();
    const vendors = previous ? before.vendors.map(v => v.id === row.id ? row : v) : [...before.vendors, row];
    apply(vault.write({ ...before, vendors }));
    return json({ instances: instances(), instanceId: row.id, ...(warning ? { warning } : {}) });
  }

  async function currentBalance() {
    const { official: key } = state;
    const revision = accountVersion;
    if (!key || !revision) throw new DeepSeekBalanceError("missing");
    const pending = balanceRequest ??= fetchDeepSeekBalance({ key, signal: account.signal, fetcher });
    try {
      const balance = await pending;
      if (revision !== accountVersion) throw new DeepSeekBalanceError("changed");
      return json({ revision, checkedAt: Date.now(), ...balance });
    } catch (error) {
      if (revision !== accountVersion) throw new DeepSeekBalanceError("changed");
      throw error;
    } finally {
      if (pending === balanceRequest) balanceRequest = undefined;
    }
  }

  async function route(rawPath: string, method: string, input: unknown, signal: AbortSignal, headers: Headers) {
    const url = new URL(rawPath, "https://local.invalid");
    const path = url.pathname;
    const body = object(input);
    signal.throwIfAborted();
    if (path === "/api/config" && (method === "PATCH" || method === "PUT")) return updateSettings(body);
    if (path === "/api/keys/test" && method === "POST") return testKey(body, AbortSignal.any([signal, account.signal]));
    if (path === "/api/deepseek/remember") {
      if (method === "PATCH") {
        if (typeof body.remember !== "boolean") throw new ModelProblem("请选择是否在此浏览器保存密钥。");
        if (body.remember !== vault.remembered()) apply(vault.write(state, body.remember));
      } else if (method !== "GET") throw new ModelProblem("请通过模型设置管理密钥。", 405);
      return json({ remember: vault.remembered() });
    }
    if (path === "/api/deepseek/balance" && method === "GET") return currentBalance();
    if (path === "/api/deepseek/ocr" || path.startsWith("/api/tts/")) {
      const result = await mediaRequest({
        pathname: path, method, body: input, signal: AbortSignal.any([signal, account.signal]), headers,
        key: state.official, revision: accountVersion, tts: state.tts, redact, fetcher,
      });
      if (result) return result;
      throw new ModelProblem("此语音操作需要配对个人自托管服务。", 409);
    }
    if (path === "/api/instances" && method === "GET") {
      if (url.searchParams.get("fresh") === "1" || !directory.confirmed && !directory.unreadable) await refreshOfficial();
      return json({ instances: instances() });
    }
    if (path === "/api/instances/hidden" && method === "GET") return json({ instances: [] });
    if (path === "/api/instances/openai-compat" && method === "POST") return saveVendor(body, signal);
    const match = path.match(/^\/api\/instances\/([A-Za-z0-9-]+)(?:\/(refresh-models|check))?$/);
    if (!match) return;
    const [, id, action] = match;
    if (action === "check" && method === "POST") return json({ ok: null });
    if (action === "refresh-models" && method === "POST" && id === OFFICIAL) {
      await refreshOfficial();
      return json({ instances: instances() });
    }
    const row = state.vendors.find(item => item.id === id);
    if (!row) throw new ModelProblem("找不到此模型渠道。", 404);
    if (action === "refresh-models" && method === "POST") return saveVendor({}, signal, row);
    if (!action && method === "PATCH") return saveVendor(body, signal, row);
    if (!action && method === "DELETE") {
      apply(vault.write({ ...state, vendors: state.vendors.filter(item => item.id !== id),
        ...(state.selection?.instanceId === id ? { selection: undefined } : {}) }));
      return json({ instances: instances() });
    }
    throw new ModelProblem("此渠道操作需要配对个人自托管服务。", 409);
  }

  async function dispatch(path: string, method: string, body?: unknown, signal?: AbortSignal, headers = new Headers()) {
    const stop = signal ? AbortSignal.any([signal, life.signal]) : life.signal;
    try {
      const result = await route(path, method, body, stop, headers);
      stop.throwIfAborted();
      return result;
    } catch (error) {
      if (stop.aborted) throw cancelled();
      const failure = error instanceof DOMException && error.name === "AbortError" ? changed() : problem(error);
      // 供应商的鉴权失败不能触发本地登录失效。
      const status = failure.status === 401 || failure.status === 403 ? 422 : failure.status;
      return json({ error: failure.message, code: failure.code }, status);
    }
  }

  async function chat(input: PageChat) {
    const { instanceId } = input.selection;
    const vendor = state.vendors.find(item => item.id === instanceId);
    if (instanceId !== OFFICIAL && !vendor) throw new ModelProblem("此厂商已不可用，请重新选择模型。", 409);
    let activeRequest = active.get(instanceId);
    if (!activeRequest) {
      activeRequest = new AbortController();
      active.set(instanceId, activeRequest);
    }
    const signal = AbortSignal.any([input.signal, life.signal, vendor ? activeRequest.signal : account.signal]);
    const locked = { ...input, ...transcript(input), selection: { ...input.selection }, signal };
    let text = "", thinking = "";
    const turn = {
      ...locked,
      onText(delta: string) { signal.throwIfAborted(); text += delta; input.onText(delta); },
      onThinking(delta: string) { signal.throwIfAborted(); thinking += delta; input.onThinking(delta); },
    };
    try {
      signal.throwIfAborted();
      if ([turn.system ?? "", turn.text, ...turn.history.map(item => item.text), ...turn.attachments.map(file => file.name)].some(secret)) {
        throw new ModelProblem("消息、历史记录或附件名中包含已保存的密钥，请移除后重试。");
      }
      if (vendor) await customChat(vendor, turn, fetcher, state.official);
      else await officialChat(directory, turn, state.official, fetcher);
      signal.throwIfAborted();
      if (!text.trim()) throw new ModelProblem("未收到可显示的回复，请稍后重试。", 502);
      return { text, ...(thinking ? { thinking } : {}) };
    } catch (error) {
      if (input.signal.aborted || life.signal.aborted) throw cancelled();
      if (signal.aborted) throw changed();
      throw problem(error);
    }
  }
  return { instances, config, selection, revision: credentialVersion, secret, dispatch, chat, clear };
}
