import * as speech from "../../shared/deepseek/speech.ts";
import type { Audio, Voice } from "./elevenlabs.ts";

// 与网页共用官方语音协议。保留原来的服务端接口和音频缓冲区。
export { ASR_MAX_BYTES, ASR_MAX_SECONDS, DeepSeekSpeechError, isDeepSeekVoice, readWav, TTS_MAX_CHARS, type WavInfo } from "../../shared/deepseek/speech.ts";

export function listVoices(): Voice[] {
  return speech.listVoices();
}

export async function synthesize(text: string, voiceId: string, key: string, signal?: AbortSignal): Promise<Audio> {
  const { bytes, mime } = await speech.synthesize(text, voiceId, key, signal);
  return { bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), mime };
}

export function transcribe(audio: Uint8Array, key: string, signal?: AbortSignal): Promise<string> {
  return speech.transcribe(audio, key, signal);
}
