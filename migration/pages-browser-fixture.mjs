// 只在验收子进程运行。浏览器向隔离的回环服务发起跨域 HTTPS 请求，后端复用官方聊天的协议样本。
// 此服务没有转发出口。浏览器只信任本轮生成的测试证书公钥，网页和生产代码都不需要修改网络函数。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import "./official-fixture.mjs";

assert.ok(process.send && process.env.GITHUB_ACTIONS === "true" && process.env.DSB_FIXTURE_HASH);
const dir = process.env.HOME;
const origin = new URL(process.env.DSB_TEST_SITE).origin;
const note = code => appendFileSync(join(dir, "official.events"), code + "\n");
const cert = join(dir, "fixture.crt");
const key = join(dir, "fixture.key");
execFileSync("openssl", [
  "req", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "1", "-subj", "/CN=api.deepseek.com",
  "-addext", "subjectAltName=DNS:api.deepseek.com", "-keyout", key, "-out", cert,
], { stdio: "ignore" });
const publicKey = new X509Certificate(readFileSync(cert)).publicKey.export({ format: "der", type: "spki" });
const pin = createHash("sha256").update(publicKey).digest("base64");

const model = createHttpsServer({ cert: readFileSync(cert), key: readFileSync(key) }, async (req, res) => {
  const stopped = new AbortController();
  res.on("close", () => { if (!res.writableFinished) stopped.abort(); });
  try {
    assert.equal(req.headers.host, "api.deepseek.com");
    assert.equal(req.headers.origin, origin);
    assert.ok(!req.headers.cookie && !req.headers["proxy-authorization"]);
    assert.match(req.url, /^\/(models|user\/balance|anthropic\/v1\/(messages|files(?:\/file_spring)?))$/);
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE");
    res.setHeader("Access-Control-Allow-Headers", "authorization, content-type, x-api-key, anthropic-beta");
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "OPTIONS") {
      note("preflight");
      res.writeHead(204).end();
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const data of req) {
      size += data.length;
      assert.ok(size <= 1024 * 1024);
      chunks.push(data);
    }
    const response = await fetch("https://api.deepseek.com" + req.url, {
      method: req.method, headers: req.headers, signal: stopped.signal, credentials: "omit", redirect: "error",
      body: size ? Buffer.concat(chunks) : undefined,
    });
    res.writeHead(response.status, { "Content-Type": response.headers.get("content-type") });
    await pipeline(Readable.fromWeb(response.body), res, { signal: stopped.signal });
  } catch {
    if (!stopped.signal.aborted) note("badTransport");
    if (!res.headersSent) res.writeHead(400);
    res.end();
  }
});

// Chromium 的测试连接只允许本进程响应指定域名，其余目标直接断开。
const entry = createServer((_req, res) => res.writeHead(403).end());
entry.on("connect", (req, socket, head) => {
  if (req.url !== "api.deepseek.com:443") return socket.destroy();
  socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  if (head.length) socket.unshift(head);
  model.emit("connection", socket);
});
entry.listen(0, "127.0.0.1", () => process.send({ pin, port: entry.address().port }));
process.on("disconnect", () => process.exit());
