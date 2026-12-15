// 仅供 Actions。两个独立的 HTTPS 站点都只监听回环，证书和 DNS 只在本轮进程中生效。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate, createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { extname, join, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";

const pagesName = "pages.deepseek.test";
// 两个不同的注册域模拟 GitHub Pages 访问个人服务，覆盖真正的跨站预检。
const serviceName = "personal.selfhost.test";
const loopback = "127.0.0.1";
const types = {
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".webp": "image/webp",
  ".woff2": "font/woff2", ".woff": "font/woff", ".webmanifest": "application/manifest+json",
  ".json": "application/json", ".wasm": "application/wasm",
};

export async function httpsSites({ home, port, report, inspect }) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  const base = process.env.DEEPSEEK_PAGES_BASE || "/DeepSeek-Bot/";
  const root = resolve("dist-pages");
  assert.ok(/^\/(?:[\w.-]+\/)*$/.test(base));
  const certPath = join(home, "test.crt");
  const keyPath = join(home, "test.key");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-sha256", "-nodes", "-days", "1",
    "-subj", "/CN=" + serviceName, "-addext", "subjectAltName=DNS:" + pagesName + ",DNS:" + serviceName,
    "-keyout", keyPath, "-out", certPath,
  ], { stdio: "ignore", timeout: 15_000 });
  const tls = { cert: await readFile(certPath), key: await readFile(keyPath) };
  const pub = new X509Certificate(tls.cert).publicKey.export({ type: "spki", format: "der" });
  const pin = createHash("sha256").update(pub).digest("base64");
  const stats = report.transport = { pages: 0, staticApi: 0, preflight: 0, crossSite: 0, exchange: 0, streams: 0, closed: 0, foreignCookies: 0, files: 0 };
  let device;
  const sites = [];
  async function start(host, handle) {
    const server = https.createServer(tls, (req, res) => {
      if (req.headers.host !== host + ":" + server.address().port) return res.writeHead(421).end();
      inspect(req.url);
      handle(req, res);
    });
    sites.push(server);
    server.listen(0, loopback);
    await once(server, "listening");
    return "https://" + host + ":" + server.address().port;
  }
  const close = () => {
    for (const server of sites) {
      server.close();
      server.closeAllConnections();
    }
  };
  try {
    const pages = await start(pagesName, async (req, res) => {
      if (req.headers.authorization || req.headers.cookie) stats.foreignCookies++;
      try {
        const path = decodeURIComponent(new URL(req.url, "https://" + pagesName).pathname);
        if (path.startsWith("/api/") || path.startsWith(base + "api/")) {
          stats.staticApi++;
          (report.misrouted ??= []).push(path.replace(/.*?\/api\//, "").split("/")[0].slice(0, 30));
        }
        if (req.method !== "GET" || !path.startsWith(base)) return res.writeHead(404).end();
        const file = resolve(root, path.slice(base.length) || "index.html");
        if (!file.startsWith(root + sep)) return res.writeHead(404).end();
        const data = await readFile(file);
        stats.pages++;
        res.writeHead(200, { "content-type": types[extname(file)] || "application/octet-stream", "cache-control": "no-store" });
        res.end(data);
      } catch {
        res.writeHead(404).end();
      }
    });
    const service = await start(serviceName, (req, res) => {
      if (!req.url.startsWith("/api/")) return res.writeHead(404).end();
      const path = req.url.split("?")[0];
      const fromPage = req.headers.origin === pages;
      if (fromPage && req.headers["sec-fetch-site"] === "cross-site") stats.crossSite++;
      if (fromPage && (req.headers.cookie || req.headers.referer)) stats.foreignCookies++;
      if (req.method === "OPTIONS") stats.preflight++;
      const headers = { ...req.headers, "accept-encoding": "identity", "x-forwarded-proto": "https", "x-forwarded-for": loopback };
      delete headers.connection;
      delete headers["x-openmausbot-cli"];
      // 保持上游 SSE 流式写入，不在反代中创建额外会话或代签授权。
      const upstream = http.request({ host: loopback, port, path: req.url, method: req.method, headers }, response => {
        if (path.endsWith("/file") && response.statusCode >= 200 && response.statusCode < 300 && req.method !== "OPTIONS") stats.files++;
        const stream = path === "/api/events" && response.statusCode === 200 && req.method === "GET";
        if (stream) {
          stats.streams++;
          res.once("close", () => { stats.closed++; });
        }
        if (path === "/api/pages/exchange" && response.statusCode === 200 && req.method === "POST") {
          stats.exchange++;
          const chunks = [];
          response.on("data", chunk => chunks.push(chunk));
          response.once("end", () => {
            // 仅在测试进程内保留回执以验证旧设备被拒绝，永不写入工件。
            try { device = JSON.parse(Buffer.concat(chunks).toString()); } catch { device = undefined; }
          });
        } else if (fromPage && response.statusCode === 200) {
          // 检查真实回包和断线前后的事件，不让跨块拆分的值逃过检查。
          const decoder = new StringDecoder("utf8");
          let carry = "";
          response.on("data", chunk => {
            const text = carry + decoder.write(chunk);
            inspect(text, true);
            carry = text.slice(-256);
          });
          response.on("end", () => inspect(carry + decoder.end(), true));
        }
        response.on("error", () => res.destroy());
        res.writeHead(response.statusCode, response.headers);
        res.flushHeaders();
        response.pipe(res);
      });
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      res.once("close", () => upstream.destroy());
      req.pipe(upstream);
    });
    const endpoint = new URL(service);
    // 负例用与浏览器相同的测试 HTTPS 入口，便于直接核对非 CORS 响应的拒绝状态。
    const request = (path, { method = "GET", body, origin = pages, token = device?.token } = {}) =>
      new Promise((resolveResponse, reject) => {
        const req = https.request({
          hostname: loopback, servername: endpoint.hostname, ca: tls.cert, port: endpoint.port, path, method,
          agent: false, signal: AbortSignal.timeout(12_000),
          headers: {
            host: endpoint.host, origin, ...(token && { authorization: "Bearer " + token }),
            ...(body && { "content-type": "application/json" }),
          },
        }, response => {
          const status = response.statusCode;
          if (response.headers["content-type"]?.startsWith("text/event-stream")) {
            response.destroy();
            resolveResponse({ status });
            return;
          }
          const chunks = [];
          response.on("data", chunk => chunks.push(chunk));
          response.on("error", reject);
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString();
            inspect(text);
            let data;
            try { data = JSON.parse(text); } catch { /* 无正文或不是 JSON */ }
            resolveResponse({ status, data, allowed: response.headers["access-control-allow-origin"] });
          });
        });
        req.on("error", reject);
        req.end(body && JSON.stringify(body));
      });
    return {
      pages, service, address: pages + base, device: () => device, request, close,
      args: [
        "--no-proxy-server", "--ignore-certificate-errors-spki-list=" + pin,
        "--host-resolver-rules=MAP " + pagesName + " 127.0.0.1,MAP " + serviceName + " 127.0.0.1,MAP * ~NOTFOUND",
      ],
    };
  } catch (error) {
    close();
    throw error;
  }
}
