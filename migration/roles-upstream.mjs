// 只供 Actions 的独立宿主进程加载。官方驱动仍构造正式请求，所有外部地址均禁止访问。
import { strict as assert } from "node:assert";

const upstream = process.env.DSB_TEAM_TEST_UPSTREAM;
assert.match(upstream ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === "https://api.deepseek.com") {
    return original(upstream + url.pathname, { ...init, redirect: "error" });
  }
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return original(input, init);
  throw new Error("角色验收不访问外部服务。");
};
