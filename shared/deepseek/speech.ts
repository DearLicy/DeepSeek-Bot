// DeepSeek 语音协议见 https://api-docs.deepseek.com/guides/tts/ 和 https://api-docs.deepseek.com/guides/asr/.
import { z } from "zod";
import { DEEPSEEK_VOICES, type DeepSeekVoice } from "../deepseek-voice.ts";

// 与聊天、余额共用官方密钥。语音地址不能通过环境变量或重定向切到其他厂商。
const API = "https://api.deepseek.com/v1/tools";
/** 官方语音合成每次最多 10,000 个计费字符，汉字按两个计费字符计算。 */
export const TTS_MAX_CHARS = 10_000;
/** 语音识别单次最多 8 MiB、120 秒。 */
export const ASR_MAX_BYTES = 8 * 1024 * 1024;
export const ASR_MAX_SECONDS = 120;
const MAX_AUDIO_BYTES = 32 * 1024 * 1024;
const MAX_JSON_BYTES = 256 * 1024;
const TIMEOUT_MS = 60_000;

const LABELS: Record<DeepSeekVoice, string> = { stella: "海星（女声）", tide: "暗潮（男声）" };
const SAMPLE_RATES = new Set([8000, 16000, 22050, 24000, 32000, 44100, 48000]);
const transcriptSchema = z.object({ text: z.string(), request_id: z.string().optional(), duration_ms: z.number().optional() });

export class DeepSeekSpeechError extends Error {
  readonly status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

export function listVoices(): Array<{ id: string; label: string }> {
  return DEEPSEEK_VOICES.map((id) => ({ id, label: LABELS[id] }));
}

export const isDeepSeekVoice = (voice: unknown): voice is DeepSeekVoice => DEEPSEEK_VOICES.some((id) => id === voice);

type SpeechTask = "tts" | "asr";
const taskName = { tts: "语音合成", asr: "语音识别" } as const;

function refusal(status: number, task: SpeechTask): DeepSeekSpeechError {
  if (status === 401 || status === 403) return new DeepSeekSpeechError("DeepSeek 密钥无效或无权访问语音服务，请在设置中检查密钥。", 409);
  if (status === 402) return new DeepSeekSpeechError("DeepSeek 账户余额不足，无法使用语音服务。");
  if (status === 429) return new DeepSeekSpeechError("同时发送的语音请求过多，请稍后再试。");
  if (status === 400 || status === 413 || status === 422) {
    return new DeepSeekSpeechError(task === "tts" ? "DeepSeek 无法朗读这段文字。" : "DeepSeek 无法识别这段录音。", status === 413 ? 413 : 400);
  }
  if (status === 408 || status === 504) return new DeepSeekSpeechError(`DeepSeek ${taskName[task]}超时，请重试。`, 504);
  if (status >= 500) return new DeepSeekSpeechError("DeepSeek 语音服务暂时不可用，请稍后再试。");
  return new DeepSeekSpeechError(`DeepSeek ${taskName[task]}失败（HTTP ${status}）。`);
}

// 请求头返回后，取消和超时仍然覆盖流式音频的读取。出错时不回显提供方返回的原文，也不自动重试计费请求。
async function request(task: SpeechTask, init: RequestInit, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<Uint8Array> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    active.throwIfAborted();
    const response = await fetcher(`${API}/${task}`, {
      ...init, redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", signal: active,
    });
    if (!response.ok || response.redirected) {
      await response.body?.cancel().catch(() => {});
      throw refusal(response.status, task);
    }
    if (task === "tts") {
      const mime = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (mime !== "audio/wav" && mime !== "audio/x-wav" && mime !== "audio/wave") {
        await response.body?.cancel().catch(() => {});
        throw new DeepSeekSpeechError("DeepSeek 返回的音频格式不支持，请稍后再试。");
      }
    }
    const bytes = await readBounded(response, task === "tts" ? MAX_AUDIO_BYTES : MAX_JSON_BYTES, task, active);
    active.throwIfAborted();
    return bytes;
  } catch (error) {
    if (signal?.aborted) throw new DeepSeekSpeechError(`已取消 DeepSeek ${taskName[task]}。`, 499);
    if (timeout.aborted) throw new DeepSeekSpeechError(`DeepSeek ${taskName[task]}超时，请重试。`, 504);
    if (error instanceof DeepSeekSpeechError) throw error;
    throw new DeepSeekSpeechError("无法连接 DeepSeek，请检查网络。");
  }
}

async function readBounded(response: Response, max: number, task: SpeechTask, signal: AbortSignal): Promise<Uint8Array> {
  // 跨域响应可以只公开长度，不公开压缩方式。此时按解压后的字节数限流，避免误判为断流。
  const encoding = response.headers.get("content-encoding")?.trim().toLowerCase();
  const plain = encoding === "identity" || (!encoding && response.type !== "cors");
  const declared = plain ? Number(response.headers.get("content-length") ?? 0) : 0;
  const tooLarge = () => new DeepSeekSpeechError(`DeepSeek ${taskName[task]}响应过大。`);
  const interrupted = () => new DeepSeekSpeechError(`DeepSeek ${taskName[task]}中断，请重试。`);
  if (declared > max) {
    await response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const stop = () => { void reader.cancel().catch(() => {}); };
  const chunks: Uint8Array[] = [];
  let size = 0;
  signal.addEventListener("abort", stop, { once: true });
  try {
    if (signal.aborted) stop();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        stop();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof DeepSeekSpeechError) throw error;
    throw interrupted();
  } finally {
    signal.removeEventListener("abort", stop);
    reader.releaseLock();
  }
  if (declared && size !== declared) throw interrupted();
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export interface WavInfo {
  format: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  seconds: number;
}

/** 要求完整的 RIFF/WAVE 文件，格式与数据块都在实际字节范围内。 */
export function readWav(bytes: Uint8Array): WavInfo | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return undefined;
  let fmt: Omit<WavInfo, "seconds"> | undefined;
  for (let at = 12; at + 8 <= bytes.byteLength;) {
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (body + size > bytes.byteLength) return undefined;
    if (tag(at) === "fmt " && size >= 16) {
      fmt = {
        format: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitsPerSample: view.getUint16(body + 14, true),
      };
    } else if (tag(at) === "data") {
      if (!fmt || !fmt.channels || !fmt.sampleRate || !fmt.bitsPerSample || !size) return undefined;
      const frame = fmt.channels * Math.ceil(fmt.bitsPerSample / 8);
      if (size % frame) return undefined;
      return { ...fmt, seconds: size / frame / fmt.sampleRate };
    }
    at = body + size + (size % 2);
  }
  return undefined;
}

function normalizeStreamingWav(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength < 12) return bytes;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE" || view.getUint32(4, true) !== 0xffffffff) return bytes;
  for (let at = 12; at + 8 <= bytes.byteLength;) {
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (tag(at) === "data" && size === 0xffffffff) {
      const normalized = new Uint8Array(bytes);
      const sizes = new DataView(normalized.buffer);
      sizes.setUint32(4, bytes.byteLength - 8, true);
      sizes.setUint32(at + 4, bytes.byteLength - body, true);
      return normalized;
    }
    if (body + size > bytes.byteLength) break;
    at = body + size + (size % 2);
  }
  return bytes;
}

export async function synthesize(text: string, voiceId: string, key: string, signal?: AbortSignal, fetcher?: typeof fetch): Promise<{ bytes: Uint8Array; mime: string }> {
  if (!key.trim()) throw new DeepSeekSpeechError("请先在设置中添加 DeepSeek 官方密钥。", 409);
  if (!isDeepSeekVoice(voiceId)) throw new DeepSeekSpeechError("请选择海星或暗潮音色。", 409);
  const spoken = text.trim();
  if (!spoken) throw new DeepSeekSpeechError("没有可朗读的文字。", 400);
  let count = 0;
  for (const character of spoken) {
    count += /\p{Script=Han}/u.test(character) ? 2 : 1;
    if (count > TTS_MAX_CHARS) throw new DeepSeekSpeechError(`每次最多朗读 ${TTS_MAX_CHARS} 个计费字符，汉字按两个计算。`, 413);
  }
  const body = JSON.stringify({ text: spoken, voice_id: voiceId, format: "wav", filter_markdown: true });
  const received = await request("tts", {
    method: "POST",
    headers: { authorization: `Bearer ${key.trim()}`, "content-type": "application/json", accept: "audio/wav" },
    body,
  }, signal, fetcher);
  if (!received.byteLength) throw new DeepSeekSpeechError("DeepSeek 返回了空音频，请重试。");
  const bytes = normalizeStreamingWav(received);
  if (!readWav(bytes)) throw new DeepSeekSpeechError("DeepSeek 返回的音频不完整，请重试。");
  return { bytes, mime: "audio/wav" };
}

export async function transcribe(audio: Uint8Array, key: string, signal?: AbortSignal, fetcher?: typeof fetch): Promise<string> {
  if (!key.trim()) throw new DeepSeekSpeechError("请先在设置中添加 DeepSeek 官方密钥。", 409);
  if (audio.byteLength > ASR_MAX_BYTES) throw new DeepSeekSpeechError("每段录音不能超过 8 MiB。", 413);
  const wav = readWav(audio);
  if (!wav || wav.format !== 1 || wav.bitsPerSample !== 16 || wav.channels > 2 || !SAMPLE_RATES.has(wav.sampleRate)) {
    throw new DeepSeekSpeechError("请使用受支持采样率的单声道或双声道 16 位 PCM WAV 录音。", 400);
  }
  if (wav.seconds > ASR_MAX_SECONDS) throw new DeepSeekSpeechError(`每段录音不能超过 ${ASR_MAX_SECONDS} 秒。`, 413);
  const form = new FormData();
  form.append("file", new Blob([audio as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "speech.wav");
  const raw = await request("asr", {
    method: "POST",
    headers: { authorization: `Bearer ${key.trim()}`, accept: "application/json" },
    body: form,
  }, signal, fetcher);
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    json = undefined;
  }
  const parsed = transcriptSchema.safeParse(json);
  if (!parsed.success || (key.trim().length >= 8 && parsed.data.text.includes(key.trim()))) throw new DeepSeekSpeechError("DeepSeek 返回的识别结果格式异常，请稍后再试。");
  return parsed.data.text.trim();
}
