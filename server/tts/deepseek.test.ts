import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../config.ts";

const KEY = "fixture-deepseek-key";

function wav(seconds: number, rate = 16_000, bits = 16): Buffer {
  const data = Math.round(seconds * rate) * (bits / 8);
  const out = Buffer.alloc(44 + data);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + data, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * (bits / 8), 28);
  out.writeUInt16LE(bits / 8, 32);
  out.writeUInt16LE(bits, 34);
  out.write("data", 36);
  out.writeUInt32LE(data, 40);
  return out;
}

let server: Server;
let status = 200;
let contentType = "audio/wav";
let reply: Buffer = wav(0.5, 24_000);
let hang = false;
let pauseAfterHeaders = false;
let streamed = false;
const seen: Array<{ url: string; method?: string; authorization?: string; type?: string; body: Buffer }> = [];
const deepseek = () => import("./deepseek.ts");
const voice = () => import("./index.ts");

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ url: req.url ?? "", method: req.method, authorization: req.headers.authorization, type: req.headers["content-type"], body: Buffer.concat(chunks) });
      if (hang) return;
      if (pauseAfterHeaders) {
        res.writeHead(200, { "content-type": contentType });
        res.write(reply.subarray(0, 8));
        streamed = true;
        return;
      }
      if (status === 307) {
        res.writeHead(307, { location: "/should-never-be-contacted" });
        res.end();
        return;
      }
      if (status !== 200) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `${KEY} private spoken text` } }));
        return;
      }
      res.writeHead(200, { "content-type": contentType });
      res.end(reply);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP fixture");
  // 模拟只安装在测试进程内，故意提供错误的旧地址以验证生产代码忽略它。
  vi.stubEnv("OMB_DEEPSEEK_SPEECH_API", "https://untrusted.invalid");
  const fetchFixture = globalThis.fetch;
  vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (url.origin !== "https://api.deepseek.com" || init.redirect !== "error" ||
        init.credentials !== "omit" || init.cache !== "no-store") throw new Error("语音请求越界");
    return fetchFixture(`http://127.0.0.1:${address.port}${url.pathname}`, init);
  });
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  status = 200;
  contentType = "audio/wav";
  reply = wav(0.5, 24_000);
  hang = false;
  pauseAfterHeaders = false;
  streamed = false;
  seen.length = 0;
});

describe("DeepSeek speech", () => {
  it("offers exactly Stella and Tide without asking the network", async () => {
    expect((await deepseek()).listVoices()).toEqual([
      { id: "stella", label: "海星（女声）" },
      { id: "tide", label: "暗潮（男声）" },
    ]);
    expect(seen).toEqual([]);
  });

  it("synthesizes WAV with only the documented fields and the bearer key", async () => {
    const audio = await (await deepseek()).synthesize("Hello there", "tide", KEY);
    expect(audio.mime).toBe("audio/wav");
    expect(Buffer.from(audio.bytes).equals(reply)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ url: "/v1/tools/tts", method: "POST", authorization: `Bearer ${KEY}` });
    expect(JSON.parse(seen[0]!.body.toString())).toEqual({ text: "Hello there", voice_id: "tide", format: "wav", filter_markdown: true });
  });

  it("repairs unknown streaming WAV lengths after the full response is read", async () => {
    const expected = wav(0.5, 24_000);
    reply = Buffer.from(expected);
    reply.writeUInt32LE(0xffffffff, 4);
    reply.writeUInt32LE(0xffffffff, 40);
    const audio = await (await deepseek()).synthesize("hello", "stella", KEY);
    expect(Buffer.from(audio.bytes)).toEqual(expected);
    await expect((await deepseek()).transcribe(reply, KEY)).rejects.toThrow("16 位 PCM WAV");
  });

  it("handles an extra padded chunk before streaming audio", async () => {
    const source = wav(0.5, 24_000);
    const extra = Buffer.from([0x4a, 0x55, 0x4e, 0x4b, 1, 0, 0, 0, 7, 0]);
    const expected = Buffer.concat([source.subarray(0, 36), extra, source.subarray(36)]);
    expected.writeUInt32LE(expected.length - 8, 4);
    reply = Buffer.from(expected);
    reply.writeUInt32LE(0xffffffff, 4);
    reply.writeUInt32LE(0xffffffff, 50);
    expect(Buffer.from((await (await deepseek()).synthesize("hello", "stella", KEY)).bytes)).toEqual(expected);
  });

  it("rejects malformed streaming WAV headers and incomplete frames", async () => {
    const { synthesize } = await deepseek();
    const streaming = wav(0.5, 24_000);
    streaming.writeUInt32LE(0xffffffff, 4);
    streaming.writeUInt32LE(0xffffffff, 40);
    for (const invalid of [streaming.subarray(0, 44), streaming.subarray(0, 45)]) {
      reply = invalid;
      await expect(synthesize("hi", "stella", KEY)).rejects.toThrow("音频不完整");
    }
    reply = Buffer.from(streaming);
    reply.writeUInt32LE(100_000, 16);
    await expect(synthesize("hi", "stella", KEY)).rejects.toThrow("音频不完整");
  });

  it("refuses bad input before any request", async () => {
    const { synthesize, transcribe, TTS_MAX_CHARS } = await deepseek();
    await expect(synthesize("hi", "alloy", KEY)).rejects.toThrow("海星或暗潮");
    await expect(synthesize("   ", "stella", KEY)).rejects.toThrow("没有可朗读的文字");
    await expect(synthesize("a".repeat(TTS_MAX_CHARS + 1), "stella", KEY)).rejects.toMatchObject({ status: 413 });
    await expect(synthesize("hi", "stella", "")).rejects.toMatchObject({ status: 409 });
    await expect(transcribe(Buffer.from("not a wav"), KEY)).rejects.toThrow("16 位 PCM WAV");
    await expect(transcribe(wav(1, 16_000, 8), KEY)).rejects.toThrow("16 位 PCM WAV");
    await expect(transcribe(wav(121), KEY)).rejects.toMatchObject({ status: 413 });
    await expect(transcribe(Buffer.alloc(8 * 1024 * 1024 + 1), KEY)).rejects.toMatchObject({ status: 413 });
    await expect(synthesize("汉".repeat(TTS_MAX_CHARS / 2 + 1), "stella", KEY)).rejects.toMatchObject({ status: 413 });
    await expect(transcribe(wav(1, 12_345), KEY)).rejects.toMatchObject({ status: 400 });
    const manyChannels = wav(1);
    manyChannels.writeUInt16LE(4, 22);
    await expect(transcribe(manyChannels, KEY)).rejects.toMatchObject({ status: 400 });
    expect(seen).toEqual([]);
  });

  it("准确处理中文计费字符的边界", async () => {
    const { synthesize, TTS_MAX_CHARS } = await deepseek();
    await synthesize("汉".repeat(TTS_MAX_CHARS / 2 - 1) + "AB", "stella", KEY);
    expect(seen).toHaveLength(1);
  });

  it("拒绝会把授权和音频带往其他路径的重定向", async () => {
    status = 307;
    const { transcribe, synthesize } = await deepseek();
    await expect(transcribe(wav(0.1), KEY)).rejects.toMatchObject({ status: 502 });
    await expect(synthesize("测试", "stella", KEY)).rejects.toMatchObject({ status: 502 });
    expect(seen.map(request => request.url)).toEqual(["/v1/tools/asr", "/v1/tools/tts"]);
  });

  it("已取消的合成与听写不会发出请求", async () => {
    const { transcribe, synthesize } = await deepseek();
    const signal = AbortSignal.abort();
    await expect(transcribe(wav(0.1), KEY, signal)).rejects.toMatchObject({ status: 499 });
    await expect(synthesize("试听", "stella", KEY, signal)).rejects.toMatchObject({ status: 499 });
    expect(seen).toHaveLength(0);
  });

  it.each(["tts", "asr"])("收到部分响应后取消 %s，停止读取且不重试", async (task) => {
    const { transcribe, synthesize } = await deepseek();
    const controller = new AbortController();
    pauseAfterHeaders = true;
    if (task === "asr") {
      contentType = "application/json";
      reply = Buffer.from(JSON.stringify({ text: "未完成的转写" }));
    }
    const pending = task === "tts"
      ? synthesize("试听", "stella", KEY, controller.signal)
      : transcribe(wav(0.1), KEY, controller.signal);
    await vi.waitFor(() => expect(streamed).toBe(true));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 499 });
    expect(seen).toHaveLength(1);
  });

  it("rejects unexpected, empty and truncated audio", async () => {
    const { synthesize } = await deepseek();
    contentType = "audio/mpeg";
    await expect(synthesize("hi", "stella", KEY)).rejects.toThrow("音频格式不支持");
    contentType = "audio/wav";
    reply = Buffer.alloc(0);
    await expect(synthesize("hi", "stella", KEY)).rejects.toThrow("空音频");
    reply = wav(0.5, 24_000).subarray(0, 1000);
    await expect(synthesize("hi", "stella", KEY)).rejects.toThrow("音频不完整");
  });

  it("never repeats a provider's error body, key or text", async () => {
    const { synthesize, transcribe } = await deepseek();
    for (const [code, expected] of [[401, 409], [402, 502], [429, 502], [400, 400], [503, 502]] as const) {
      status = code;
      const error = (await synthesize("private spoken text", "stella", KEY).then(() => null, (e: unknown) => e)) as Error & { status: number };
      expect(error.status).toBe(expected);
      expect(error.message).not.toContain(KEY);
      expect(error.message).not.toContain("private spoken text");
      const heard = (await transcribe(wav(1), KEY).then(() => null, (e: unknown) => e)) as Error;
      expect(heard.message).not.toContain(KEY);
    }
  });

  it("stops when the caller cancels", async () => {
    hang = true;
    const controller = new AbortController();
    const pending = (await deepseek()).synthesize("hi", "stella", KEY, controller.signal);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 499 });
  });

  it("sends the recording as the multipart file and returns the transcript", async () => {
    contentType = "application/json";
    reply = Buffer.from(JSON.stringify({ text: " hello world ", request_id: "r1", duration_ms: 1000 }));
    const recording = wav(1);
    expect(await (await deepseek()).transcribe(recording, KEY)).toBe("hello world");
    expect(seen[0]).toMatchObject({ url: "/v1/tools/asr", method: "POST", authorization: `Bearer ${KEY}` });
    expect(seen[0]!.type).toMatch(/^multipart\/form-data/);
    const body = seen[0]!.body.toString("latin1");
    expect(body).toContain('name="file"; filename="speech.wav"');
    expect(body).not.toContain('name="language"');
    expect(body).not.toContain('name="model"');
  });

  it("rejects a malformed transcript", async () => {
    contentType = "application/json";
    reply = Buffer.from(JSON.stringify({ transcript: "no" }));
    await expect((await deepseek()).transcribe(wav(1), KEY)).rejects.toThrow("识别结果格式异常");
    reply = Buffer.from("{");
    await expect((await deepseek()).transcribe(wav(1), KEY)).rejects.toThrow("识别结果格式异常");
  });
});

describe("DeepSeek as the voice provider", () => {
  const cfg: AppConfig = { deepseek: { key: KEY }, tts: { provider: "deepseek", voice: "stella" } };

  it("单密钥新安装选用海星，启用语音能力不写入偏好、不发起计费请求", async () => {
    const tts = await voice();
    const fresh = { deepseek: { key: KEY } };
    expect(tts.describeVoice(fresh)).toMatchObject({ provider: "deepseek", configured: true, ready: true, voice: "stella" });
    expect(tts.describeVoice(fresh)).not.toHaveProperty("everyReply", true);
    expect(tts.describeVoice({ ...fresh, tts: { voice: "tide" } })).toMatchObject({ voice: "tide", ready: true });
    expect(fresh).not.toHaveProperty("tts");
    expect(await tts.listVoices(fresh)).toHaveLength(2);
    expect(seen).toHaveLength(0);
    await tts.speak(fresh, "试听");
    expect(seen).toHaveLength(1);
    expect(JSON.parse(seen[0]!.body.toString()).voice_id).toBe("stella");
  });

  it("保留原有用户的显式选择和旧式语音配置", async () => {
    const tts = await voice();
    for (const provider of ["elevenlabs", "openai", "fish", "system", "gemini", "cartesia", "chatterbox", "xai"] as const) {
      expect(tts.voiceProvider({ deepseek: { key: KEY }, tts: { provider } })).toBe(provider);
    }
    for (const legacy of [{ key: "fixture-only" }, { fishKey: "fixture-only" }, { voice: "alloy" }, { baseUrl: "http://localhost" }]) {
      expect(tts.voiceProvider({ deepseek: { key: KEY }, tts: legacy })).not.toBe("deepseek");
    }
    expect(seen).toHaveLength(0);
  });

  it("is ready with the saved DeepSeek key and never shows it", async () => {
    const tts = await voice();
    expect(tts.describeVoice(cfg)).toMatchObject({ provider: "deepseek", configured: true, ready: true, voice: "stella" });
    expect(JSON.stringify(tts.describeVoice(cfg))).not.toContain(KEY);
    expect(tts.providerConfigured({ tts: { provider: "deepseek" } })).toBe(false);
    const empty = { ...cfg, deepseek: { key: "   " } };
    expect(tts.describeVoice(empty)).toMatchObject({ configured: false, ready: false });
    expect(await tts.listVoices(empty)).toEqual([]);
    expect(tts.voiceConfigured({ ...cfg, tts: { provider: "deepseek", voice: "alloy" } })).toBe(false);
  });

  it("speaks in the bot's DeepSeek voice, or the workspace's for a voice from another catalog", async () => {
    const tts = await voice();
    await tts.speak(cfg, "one", "tide");
    await tts.speak(cfg, "two", "21m00Tcm4TlvDq8ikWAM");
    expect(seen.map((request) => JSON.parse(request.body.toString()).voice_id)).toEqual(["tide", "stella"]);
    expect(tts.voiceReady(cfg, "21m00Tcm4TlvDq8ikWAM")).toBe(true);
  });
});
