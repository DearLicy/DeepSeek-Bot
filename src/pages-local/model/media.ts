import { recognizeDeepSeekFile } from "../../../shared/deepseek/files";
import { isDeepSeekVoice, listVoices, synthesize, transcribe } from "../../../shared/deepseek/speech";
import { DEFAULT_DEEPSEEK_VOICE } from "../../../shared/deepseek-voice";
import { redactSecretsInText } from "../../../shared/redact";
import { toUtterances, VOICE_FIRST_BLOCK_MAX_CHARS } from "../../../server/tts/speech-text";
import { json, ModelProblem, object, type VoiceOptions } from "./types";

type MediaRequest = {
  pathname: string; method: string; body: unknown; headers: Headers; signal: AbortSignal;
  key: string; revision?: string; tts: VoiceOptions; fetcher: typeof fetch; redact(text: string): string;
};

function bytes(body: unknown) {
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  throw new ModelProblem("未收到完整的文件，请重新选择。");
}

export async function mediaRequest(input: MediaRequest) {
  const { pathname, method, body, headers, key, revision, tts, signal, fetcher } = input;
  if (pathname === "/api/tts/voices" && method === "GET") return json({ voices: listVoices() });
  if (method !== "POST") return;
  const settings = object(body);
  const requested = isDeepSeekVoice(settings.voiceId) ? settings.voiceId : tts.voice || DEFAULT_DEEPSEEK_VOICE;
  if (pathname === "/api/tts/prepare" || pathname === "/api/tts/speak") {
    const text = redactSecretsInText(input.redact(typeof settings.text === "string" ? settings.text : ""));
    if (pathname.endsWith("/prepare")) return json({
      ready: Boolean(key && isDeepSeekVoice(requested)),
      utterances: toUtterances(text, { firstBlockMaxChars: VOICE_FIRST_BLOCK_MAX_CHARS }),
    });
    if (!isDeepSeekVoice(requested)) throw new ModelProblem("请选择海星或暗潮音色。");
    const audio = await synthesize(text, requested, key, signal, fetcher);
    signal.throwIfAborted();
    return new Response(new Uint8Array(audio.bytes), { headers: { "content-type": audio.mime, "cache-control": "no-store" } });
  }
  if (pathname === "/api/tts/transcribe") {
    const text = await transcribe(bytes(body), key, signal, fetcher);
    signal.throwIfAborted();
    return json({ text: input.redact(text) });
  }
  if (pathname === "/api/deepseek/ocr") {
    if (!key || !revision) throw new ModelProblem("请先设置 DeepSeek 官方密钥。", 409);
    if (headers.get("x-omb-deepseek-revision") !== revision) throw new ModelProblem("账户已更换，请重新选择识别文件。", 409);
    const format = headers.get("x-omb-ocr-format");
    if (!format || !/^(?:pdf|docx?|pptx?|bmp|tiff?|jpe?g|jfif|png|gif|webp)$/.test(format)) {
      throw new ModelProblem("请选择 PDF、Word、PowerPoint 或常用图片。");
    }
    const file = new Blob([new Uint8Array(bytes(body))]);
    const result = await recognizeDeepSeekFile({ key, signal, file, name: "scan." + format, fetcher });
    signal.throwIfAborted();
    return json({ ...result, text: input.redact(result.text), revision });
  }
}
