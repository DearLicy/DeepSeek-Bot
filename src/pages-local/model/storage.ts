import { z } from "zod";
import { compatibleEndpoint, compatibleModelText } from "../../../shared/compatible-endpoint";
import { DEEPSEEK_VOICES } from "../../../shared/deepseek-voice";
import { VOICE_PLAYBACK_RATES } from "../../../shared/voice-playback";
import { isEffortLevel, type EffortLevel } from "../../../shared/wire";
import { ModelProblem, type PageOptions, type PageStorage } from "./types";

const key = z.string().max(512).regex(/^[!-~]*$/);
const name = z.string().trim().min(1).max(200).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const id = z.string().regex(/^openai-compat-[a-z0-9-]{1,64}$/);
const model = z.object({ id: name, label: name, image: z.boolean().optional() }).strict();
const vendor = z.object({
  id, name: name.max(80), key, url: z.string().max(2048).refine(raw => endpoint(raw) === raw),
  managed: z.array(name).max(64), models: z.array(model).max(4096),
  replyWaitMinutes: z.number().int().min(1).max(60).optional(),
}).strict();
const channel = z.object({
  version: z.literal(1), official: key, vendors: z.array(vendor).max(64),
  selection: z.object({
    instanceId: name, model: name, effort: z.custom<EffortLevel>(isEffortLevel).optional(), webSearch: z.boolean().optional(),
  }).strict().optional(),
  tts: z.object({
    voice: z.enum(DEEPSEEK_VOICES).optional(), everyReply: z.boolean().optional(),
    playbackRate: z.custom<typeof VOICE_PLAYBACK_RATES[number]>(n => VOICE_PLAYBACK_RATES.some(rate => n === rate)).optional(),
    callPauseMs: z.number().int().min(0).max(60_000).optional(),
  }).strict(),
}).strict();
export type Vendor = z.infer<typeof vendor>;
export type Channels = z.infer<typeof channel>;
export const emptyChannels = (): Channels => ({ version: 1, official: "", vendors: [], tts: {} });

export function endpoint(value: unknown) {
  const url = typeof value === "string" && compatibleEndpoint(value);
  if (!url) return;
  const { protocol, hostname } = new URL(url);
  if (protocol !== "https:" && !(protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(hostname))) return;
  return url;
}

export function exposed(text: string, secret?: string) {
  if (!secret) return false;
  if (text.trim() === secret || text.includes(JSON.stringify(secret))) return true;
  return secret.length >= 6 && (text.includes(secret) || text.includes(JSON.stringify(secret).slice(1, -1)) ||
    text.includes(encodeURIComponent(secret)));
}

export function guardVendorKey(value: string, official: string) {
  if (exposed(value, official)) throw new ModelProblem("自定义渠道请使用该厂商提供的密钥。", 400, "official_key_for_custom_endpoint");
}

function validate(source: unknown) {
  const parsed = channel.safeParse(source);
  if (!parsed.success) throw new ModelProblem("渠道配置无效，请检查地址、密钥和模型标识。");
  const state = parsed.data;
  const keys = [state.official, ...state.vendors.map(row => row.key)].filter(Boolean);
  const identifiers = new Set<string>();
  for (const row of state.vendors) {
    guardVendorKey(row.key, state.official);
    if (identifiers.has(row.id)) throw new ModelProblem("重复的渠道标识。");
    identifiers.add(row.id);
    const publicFields = [row.name, row.id, row.url, ...row.managed, ...row.models.flatMap(m => [m.id, m.label])];
    if (publicFields.some(field => keys.some(k => exposed(field, k)))) {
      throw new ModelProblem("请勿在厂商地址、名称或模型标识中填入密钥。");
    }
  }
  if (state.selection && keys.some(k => !compatibleModelText(state.selection?.model, k) || exposed(state.selection!.instanceId, k))) {
    throw new ModelProblem("请勿在模型设置中填入密钥。");
  }
  return state;
}

function storage(kind: "sessionStorage" | "localStorage"): PageStorage | undefined {
  try { return typeof window === "undefined" ? undefined : window[kind]; } catch { return; }
}
function read(target: PageStorage | undefined, slot: string) {
  try {
    const raw = target?.getItem(slot);
    if (raw && raw.length <= 2 * 1024 * 1024) return { value: validate(JSON.parse(raw)), raw };
  } catch { /* 禁止存储或旧格式损坏时，仍允许使用空白会话。 */ }
}

// 只认本版专用槽，不扫描旧站、本机、配对设备或插件的数据。密钥永不进入聊天数据库。
export function channelStorage(provided: PageOptions["storage"]) {
  const { session, local } = provided ?? { session: storage("sessionStorage"), local: storage("localStorage") };
  const slot = "deepseek-bot:channels:v1:" + import.meta.env.BASE_URL;
  let expected: string | undefined;
  let remembered = false;
  function initial() {
    const current = read(session, slot);
    if (current) return current.value;
    const saved = read(local, slot);
    expected = saved?.raw;
    remembered = !!saved;
    return saved?.value ?? emptyChannels();
  }
  function write(source: Channels, persist = remembered) {
    const state = validate(source);
    const raw = JSON.stringify(state);
    if (raw.length > 2 * 1024 * 1024) throw new ModelProblem("浏览器中的渠道配置过大，请精简模型列表。", 413);
    try {
      if (remembered && local?.getItem(slot) !== expected) {
        throw new ModelProblem("其他窗口已更改渠道配置，请刷新后重试。", 409);
      }
      if (persist) {
        if (!local) throw new ModelProblem("浏览器未开放长期存储，当前仅能在本页使用密钥。", 409);
        if (!remembered && local.getItem(slot)) {
          throw new ModelProblem("其他标签页已保存渠道设置，请先核对后再操作。", 409);
        }
        local.setItem(slot, raw);
        try { if (!remembered) session?.removeItem(slot); }
        catch {
          local.removeItem(slot);
          throw new ModelProblem("无法清理本标签页的旧设置，请检查浏览器存储权限。", 409);
        }
        expected = raw;
      } else {
        session?.setItem(slot, raw);
        if (remembered) local?.removeItem(slot);
        expected = undefined;
      }
      remembered = persist;
      return state;
    } catch (error) {
      if (error instanceof ModelProblem) throw error;
      throw new ModelProblem("无法更新浏览器中的渠道设置，请检查存储权限和可用空间。", 409);
    }
  }
  function watch(change: (state: Channels) => void) {
    if (provided || typeof window === "undefined") return () => {};
    const onStorage = (event: StorageEvent) => {
      if (!remembered || event.storageArea !== local || (event.key !== slot && event.key !== null)) return;
      const value = read(local, slot);
      expected = value?.raw;
      remembered = !!value;
      change(value?.value ?? emptyChannels());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }
  function release() {
    expected = undefined;
    remembered = false;
  }
  return { initial, write, remembered: () => remembered, watch, release };
}
