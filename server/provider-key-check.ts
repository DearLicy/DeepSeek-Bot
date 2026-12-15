// OpenRouter's catalog is public, so /key proves the key there; elsewhere /models proves only catalog access. Keys go only over TLS (or loopback).
import { isIP } from "node:net";
import { compatibleEndpoint, compatibleModelRows } from "../shared/compatible-endpoint.ts";
import { DeepSeekModelsError, fetchDeepSeekModels } from "../shared/deepseek/models.ts";
import { readDeepSeekJson } from "../shared/deepseek/json.ts";

export type ProviderKeyKind = "anthropic" | "openai" | "openrouter" | "openaiCompat" | "xai" | "mistral" | "cerebras" | "groq" | "greenference" | "modelgo" | "meta";

export type ProviderKeyVerdict =
  /** `freeTier`: OpenRouter's /key says the account never bought credit, so paid models refuse it. */
  | { ok: true; check: "authentication" | "models"; models: string[]; freeTier?: boolean }
  | { ok: false; reason: "rejected" | "unreachable" | "unexpected"; status?: number };

export const PROVIDER_KEY_KINDS: readonly ProviderKeyKind[] = ["anthropic", "openai", "openrouter", "openaiCompat", "xai", "mistral", "cerebras", "groq", "greenference", "modelgo", "meta"];

/** What a paired phone may write per provider. DeepSeek and OpenCode keys are saved unchecked, as the desktop saves them. */
const PHONE_KEY_FIELDS: Readonly<Record<string, Readonly<Record<string, "string" | "boolean">>>> = {
  anthropic: { key: "string", everyClaudeBot: "boolean" },
  ...Object.fromEntries(PROVIDER_KEY_KINDS.filter((kind) => kind !== "anthropic" && kind !== "openaiCompat").map((kind) => [kind, { key: "string" }])),
  deepseek: { key: "string" },
  opencodeGo: { apiKey: "string" },
  openaiCompat: { key: "string", url: "string", model: "string" },
};

/** An address a phone may name for a key: https only (as the phone sends it), so the computer reaches no plain-http
 * service on its own network on a phone's word. */
export function isPhoneProviderUrl(url: string): boolean {
  return url.length <= 2048 && /^https:\/\//i.test(url) && compatibleEndpoint(url) !== null;
}

/** True when `body` sets only provider keys, so a paired phone's config write cannot widen into anything else. A phone
 * names an OpenAI-compatible server's address only with the key that goes there, so a saved key never follows an address
 * a phone chose. */
export function isPhoneKeyPatch(body: unknown): boolean {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const entries = Object.entries(body);
  return entries.length > 0 && entries.every(([kind, entry]) => {
    const fields = Object.hasOwn(PHONE_KEY_FIELDS, kind) ? PHONE_KEY_FIELDS[kind] : undefined;
    const keyField = kind === "opencodeGo" ? "apiKey" : "key";
    if (fields === undefined || typeof entry !== "object" || entry === null || Array.isArray(entry) || !Object.hasOwn(entry, keyField)) return false;
    if (!Object.entries(entry).every(([name, value]) => Object.hasOwn(fields, name) && typeof value === fields[name])) return false;
    const { url, key } = entry as { url?: string; key?: string };
    return url === undefined || (Boolean(key?.trim()) && isPhoneProviderUrl(url));
  });
}

const DEFAULT_URLS: Record<ProviderKeyKind, string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  openaiCompat: "https://openrouter.ai/api/v1",
  xai: "https://api.x.ai/v1",
  mistral: "https://api.mistral.ai/v1",
  cerebras: "https://api.cerebras.ai/v1",
  groq: "https://api.groq.com/openai/v1",
  greenference: "https://llm.eu.greenference.com/v1",
  modelgo: "https://api.modelgo.ai/v1",
  meta: "https://api.meta.ai/v1",
};

const MAX_MODELS = 5;

/** A URL hostname on this machine: the only place a key may go over plain http. */
export function isLoopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
}

/** `{root}/{path}`, or null when a key must not be sent there: https anywhere, plain http only to this machine. */
export function keySafeUrl(root: string, path: string): URL | null {
  const base = compatibleEndpoint(root);
  if (!base) return null;
  let url: URL;
  try {
    url = new URL(`${base}/${path}`);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol === "https:") return url;
  return url.protocol === "http:" && isLoopback(url.hostname) ? url : null;
}

export function providerBaseUrl(provider: ProviderKeyKind, base?: string | null): string {
  return (base?.trim() || DEFAULT_URLS[provider]).replace(/\/+$/, "");
}

export function providerModelsUrl(provider: ProviderKeyKind, base?: string | null): string {
  const root = providerBaseUrl(provider, base);
  if (provider === "anthropic") return root.endsWith("/v1") ? `${root}/models` : `${root}/v1/models`;
  return `${root}/models`;
}

/** 仅查询官方模型目录。任何调用方都无权在这里选择其他地址。 */
export async function checkDeepSeekKey(key: string, fetcher: typeof fetch = fetch): Promise<ProviderKeyVerdict> {
  try {
    const models = await fetchDeepSeekModels({ key, fetcher });
    return { ok: true, check: "models", models: models.map(({ id }) => id) };
  } catch (error) {
    const status = error instanceof DeepSeekModelsError ? error.status : 502;
    const reason = status === 401 || status === 403 ? "rejected" : status === 502 || status === 504 ? "unreachable" : "unexpected";
    return { ok: false, reason, status };
  }
}

export async function checkProviderKey(
  input: { provider: ProviderKeyKind; key: string; url?: string | null },
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<ProviderKeyVerdict> {
  if (!input.key.trim() || /[\p{Cc}]/u.test(input.key)) return { ok: false, reason: "rejected" };
  const base = compatibleEndpoint(providerBaseUrl(input.provider, input.url));
  if (!base) return { ok: false, reason: "unexpected" };
  let url: URL;
  try {
    url = new URL(providerModelsUrl(input.provider, base));
  } catch {
    return { ok: false, reason: "unexpected" };
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    return { ok: false, reason: "unexpected" };
  }
  const authenticate = (input.provider === "openaiCompat" || input.provider === "openrouter")
    && url.origin === "https://openrouter.ai" && url.pathname === "/api/v1/models";
  if (authenticate) url.pathname = "/api/v1/key";
  const headers: Record<string, string> =
    input.provider === "anthropic"
      ? { "x-api-key": input.key, "anthropic-version": "2023-06-01" }
      : { authorization: `Bearer ${input.key}` };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Never follow a redirect: the key must not be replayed to whichever host the front door points at.
    const response = await fetchImpl(url, { headers, signal: controller.signal, redirect: "manual", credentials: "omit", cache: "no-store" });
    if (!response.ok || response.redirected) void response.body?.cancel().catch(() => {});
    if (response.redirected) return { ok: false, reason: "unexpected" };
    if (response.status === 401 || response.status === 403) return { ok: false, reason: "rejected", status: response.status };
    if (!response.ok) return { ok: false, reason: "unexpected", status: response.status };
    const body: unknown = await readDeepSeekJson(response, 8 * 1024 * 1024, controller.signal).catch(() => null);
    if (!body || typeof body !== "object") return { ok: false, reason: "unexpected", status: response.status };
    if (authenticate) {
      const data = (body as { data?: unknown }).data;
      const freeTier = data && typeof data === "object" && !Array.isArray(data) ? (data as { is_free_tier?: unknown }).is_free_tier : undefined;
      if (typeof freeTier !== "boolean") return { ok: false, reason: "unexpected", status: response.status };
      return { ok: true, check: "authentication", models: [], freeTier };
    }
    const models = compatibleModelRows(body, input.key, 120)?.slice(0, MAX_MODELS).map(({ id }) => id) ?? null;
    return models === null
      ? { ok: false, reason: "unexpected", status: response.status }
      : { ok: true, check: "models", models };
  } catch {
    return { ok: false, reason: "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}
