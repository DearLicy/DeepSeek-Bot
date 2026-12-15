// 只控制模型夹具的第二次回复。审批通过后，真实 DSH 必须等待浏览器完全关闭才会收到写文件指令。
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { scenario } from "./work-upstream.mjs";

if (process.env.GITHUB_ACTIONS !== "true" || !process.env.DSB_FIXTURE_HASH) {
  throw new Error("请在隔离的配对验收服务中运行。");
}
const original = globalThis.fetch;
let waited = false;
globalThis.fetch = async (resource, init) => {
  const url = new URL(resource instanceof Request ? resource.url : resource);
  if (!waited && url.href === "https://api.deepseek.com/anthropic/v1/messages") {
    const req = new Request(resource, init);
    const body = await req.clone().json();
    if (body.stream && body.tools?.some(tool => tool.name === "plugin_manager") &&
        JSON.stringify(body.messages).includes(scenario.begin) &&
        body.messages.some(item => Array.isArray(item.content) &&
          item.content.some(block => block.type === "tool_result" && !block.is_error && block.tool_use_id === "toolu_work_review"))) {
      waited = true;
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(60_000)]);
      writeFileSync(join(process.env.HOME, "reviewed"), "1", { flag: "wx", mode: 0o600 });
      while (!existsSync(join(process.env.HOME, "tab-closed"))) await delay(100, undefined, { signal });
      signal.throwIfAborted();
    }
    return original(req);
  }
  return original(resource, init);
};
