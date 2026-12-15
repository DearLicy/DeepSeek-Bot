// 只在 Actions 的隔离服务进程模拟官方 HTTP 上游。三款引擎、工具与审批均由真实进程执行。
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { isMainThread } from "node:worker_threads";

export const scenario = {
  model: "deepseek-flash",
  begin: "请核对已启用的插件，并在项目中生成一份交接说明，作为文件交付。",
  reply: "项目交接说明已经写入，核对编号是海棠七号。",
  name: "handoff.md",
  content: "# 项目交接说明\n\n已核对工作环境，下一步复查交付记录。\n",
  next: "请复述刚才交接说明的核对编号。",
  continued: "刚才的核对编号是海棠七号。",
  hold: "请继续整理项目本月的计划，我稍后会停止本轮工作。",
  codex: "请给交接任务起一个简短的工程代号。",
  codexReply: "建议工程代号为松柏。",
  claude: "请用一句话介绍项目交接的目标。",
  claudeReply: "交接目标是让后续参与者知道下一步该做什么。",
};

const model = scenario.model;
const data = event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n";
function frames(events) {
  return new Response(events.map(data).join(""), { headers: { "content-type": "text/event-stream; charset=utf-8" } });
}

function messages(request, block) {
  const tool = block.type === "tool_use";
  const message = {
    id: "msg_" + randomUUID(), type: "message", role: "assistant", model,
    usage: { input_tokens: 21, output_tokens: 15 }, stop_reason: tool ? "tool_use" : "end_turn",
    content: [block], stop_sequence: null,
  };
  if (!request.stream) return Response.json(message);
  return frames([
    { type: "message_start", message: { ...message, stop_reason: null, content: [], usage: { input_tokens: 21, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: tool ? { ...block, input: {} } : { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: tool
      ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
      : { type: "text_delta", text: block.text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 15 } },
    { type: "message_stop" },
  ]);
}

function responses(request, text) {
  const part = { type: "output_text", text, annotations: [], logprobs: [] };
  const item = { id: "msg_" + randomUUID(), type: "message", role: "assistant", status: "completed", content: [part] };
  const response = {
    id: "resp_" + randomUUID(), object: "response", created_at: Math.floor(Date.now() / 1000),
    model, status: "completed", output: [item], store: false, error: null, incomplete_details: null,
    usage: { input_tokens: 21, output_tokens: 15, total_tokens: 36,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
  };
  if (!request.stream) return Response.json(response);
  const pending = { ...response, status: "in_progress", usage: null, output: [] };
  const ref = { output_index: 0, content_index: 0, item_id: item.id };
  return frames([
    { type: "response.created", response: pending },
    { type: "response.in_progress", response: pending },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } },
    { type: "response.content_part.added", ...ref, part: { ...part, text: "" } },
    { type: "response.output_text.delta", ...ref, delta: text, logprobs: [] },
    { type: "response.output_text.done", ...ref, text, logprobs: [] },
    { type: "response.content_part.done", ...ref, part },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ].map((event, sequence_number) => ({ ...event, sequence_number })));
}

function install(digest, local, official) {
  if (process.env.GITHUB_ACTIONS !== "true" || !/^[\da-f]{64}$/.test(digest)) throw new Error("仅允许在隔离测试环境运行。");
  const note = name => appendFileSync(join(process.env.HOME, "work.events"), name + "\n");
  const reject = name => {
    note(name);
    return Response.json({ error: "当前测试请求未符合约定。" }, { status: 400 });
  };
  globalThis.fetch = async (resource, options) => {
    const url = new URL(resource instanceof Request ? resource.url : resource);
    if (url.protocol === "http:" && url.hostname === "127.0.0.1") {
      // DSH 的本机登录故意使用手动重定向，复用真实 fetch 和原参数。
      return local(resource, options);
    }
    const codex = url.pathname === "/responses";
    if (url.origin !== "https://api.deepseek.com" || (!codex && url.pathname !== "/anthropic/v1/messages")) {
      return official(resource, options);
    }
    const req = new Request(resource, options);
    const key = codex ? req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1] : req.headers.get("x-api-key");
    if (!key || createHash("sha256").update(key).digest("hex") !== digest) return reject("badKey");
    if (url.search || url.hash || url.username || url.password || req.method !== "POST" ||
        req.redirect !== "error" || req.credentials !== "omit") return reject("badRequest");
    const body = await req.json();
    const history = JSON.stringify(body.messages ?? body.input ?? []);
    if (history.includes(key)) return reject("badContent");
    if (body.model !== model) return reject("badModel");
    const answer = text => codex ? responses(body, text) : messages(body, { type: "text", text });
    if (history.includes("Generate the session title") || !body.stream) return answer("项目交接");
    if (codex && history.includes(scenario.codex)) {
      note("codex");
      return answer(scenario.codexReply);
    }
    if (!codex && history.includes(scenario.claude)) {
      note("claude");
      return answer(scenario.claudeReply);
    }
    // 限定 DSH 的工具目录，排除应用启动、标题生成和摘要请求。
    const tools = new Set(body.tools?.map(item => item.name));
    if (codex || !tools.has("plugin_manager")) {
      note("auxiliary");
      return answer("项目交接");
    }
    if (history.includes(scenario.hold)) {
      note("waiting");
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(": 等待停止\n\n"));
          req.signal.addEventListener("abort", () => {
            note("aborted");
            controller.error(new DOMException("取消", "AbortError"));
          }, { once: true });
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    if (history.includes(scenario.next)) {
      if (!history.includes(scenario.reply)) return reject("badHistory");
      note("next");
      return answer(scenario.continued);
    }
    if (!history.includes(scenario.begin)) return answer("项目交接");
    if (!tools.has("write") || !tools.has("present")) return reject("badTools");
    const results = body.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
      .filter(part => part.type === "tool_result");
    const steps = [
      ["review", "plugin_manager", { action: "list_plugins" }],
      ["write", "write", { file_path: scenario.name, content: scenario.content }],
      ["present", "present", { files: [{ path: scenario.name, description: "交接说明" }] }],
    ];
    for (const [step, name, input] of steps) {
      const id = "toolu_work_" + step;
      const result = results.find(item => item.tool_use_id === id);
      if (!result) {
        note(step);
        return messages(body, { type: "tool_use", id, name, input });
      }
      if (result.is_error) return reject("badTool" + step);
    }
    note("completed");
    return answer(scenario.reply);
  };
  if (isMainThread) note("ready");
}

if (process.env.DSB_FIXTURE_HASH) {
  const local = globalThis.fetch;
  // 复用 P2 的密钥、模型、余额和外部网络阻断实现。
  await import("./official-fixture.mjs");
  install(process.env.DSB_FIXTURE_HASH, local, globalThis.fetch);
}
