import { createServer, type Server } from "node:http";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "fixture-deepseek-key";
const encoders = { gzip: gzipSync, deflate: deflateSync, br: brotliCompressSync };

function recording(): Buffer {
  const data = 3_200;
  const wav = Buffer.alloc(44 + data);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + data, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(data, 40);
  return wav;
}

let server: Server;
let reply: Buffer;
let contentType: string;
let encoding: keyof typeof encoders | undefined;
let truncate = false;
const paths: string[] = [];
const provider = () => import("./deepseek.ts");

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      paths.push(req.url ?? "");
      const wire = encoding ? encoders[encoding](reply) : reply;
      res.writeHead(200, {
        "content-type": contentType,
        "content-length": wire.byteLength,
        ...(encoding ? { "content-encoding": encoding } : {}),
        connection: "close",
      });
      res.end(truncate ? wire.subarray(0, wire.byteLength - 5) : wire);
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
  reply = recording();
  contentType = "audio/wav";
  encoding = undefined;
  truncate = false;
  paths.length = 0;
});

describe("DeepSeek speech over HTTP content encodings", () => {
  it.each(["gzip", "deflate", "br"] as const)("accepts complete %s audio through native fetch", async (codec) => {
    encoding = codec;
    const audio = await (await provider()).synthesize("hello", "stella", KEY);
    expect(Buffer.from(audio.bytes)).toEqual(reply);
    expect(audio.mime).toBe("audio/wav");
    expect(paths).toEqual(["/v1/tools/tts"]);
  });

  it("accepts a compressed transcription without comparing decoded and wire lengths", async () => {
    contentType = "application/json";
    encoding = "gzip";
    reply = Buffer.from(JSON.stringify({ text: "  你好，世界  " }));
    expect(await (await provider()).transcribe(recording(), KEY)).toBe("你好，世界");
    expect(paths).toEqual(["/v1/tools/asr"]);
  });

  it("still bounds the decoded transcription even when the compressed body is small", async () => {
    contentType = "application/json";
    encoding = "gzip";
    reply = Buffer.from(JSON.stringify({ text: "a".repeat(256 * 1024) }));
    expect(gzipSync(reply).byteLength).toBeLessThan(1_024);
    await expect((await provider()).transcribe(recording(), KEY)).rejects.toThrow("语音识别响应过大");
  });

  it("still rejects an unencoded response cut short of its Content-Length", async () => {
    truncate = true;
    await expect((await provider()).synthesize("hello", "stella", KEY)).rejects.toThrow("语音合成中断");
  });
});
