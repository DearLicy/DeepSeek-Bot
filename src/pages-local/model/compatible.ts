import { compatibleModelRows, compatibleModelText } from "../../../shared/compatible-endpoint";
import { readDeepSeekJson } from "../../../shared/deepseek/json";
import { readDeepSeekFrames } from "../../../shared/deepseek/stream";
import { endpoint, exposed, guardVendorKey, type Vendor } from "./storage";
import { cancelled, failHttp, ModelProblem, NETWORK, object, type CustomInstance, type PageChat } from "./types";

export function customInstance(row: Vendor): CustomInstance {
  const options = row.managed.length
    ? row.managed.map(id => ({ id, label: id }))
    : row.models.map(({ id, label }) => ({ id, label }));
  const ready = !!options.length;
  return {
    instanceId: row.id, driverKind: "openai-compat", access: "custom", displayName: row.name,
    url: row.url, replyWaitMinutes: row.replyWaitMinutes, managedModels: [...row.managed],
    snapshot: ready ? { state: "available", authenticated: true, billing: "metered" } : {
      state: "unavailable", reason: "尚未获得模型列表，请刷新或手动填写模型标识。",
    },
    models: { default: options[0]?.id ?? "", options },
    capabilities: { images: row.models.some(model => model.image), queueing: true },
    ...(!ready ? { modelsUnreadable: "failed" as const, modelsUnconfirmed: true as const } : {}),
  };
}

export function customServer(body: Record<string, unknown>, official: string, previous?: Vendor): Vendor {
  const url = endpoint(body.url ?? previous?.url);
  if (!url || url.length > 2048) throw new ModelProblem("请输入使用 HTTPS 的模型地址，或使用本机回环地址。");
  let decoded: string;
  try { decoded = decodeURIComponent(url); } catch { throw new ModelProblem("请检查厂商地址中的转义字符。"); }
  if (body.customHeaders !== undefined) throw new ModelProblem("如需使用额外请求头，请配对个人自托管服务。", 409);
  const rawKey = body.apiKey ?? body.key;
  const key = typeof rawKey === "string" ? rawKey.trim() : previous?.key ?? "";
  if (!/^[!-~]{0,512}$/.test(key)) throw new ModelProblem("请检查厂商的密钥格式。");
  if (previous && previous.url !== url && previous.key && !rawKey) {
    throw new ModelProblem("厂商地址已变更，请重新填写密钥。");
  }
  for (const field of [url, decoded, key]) guardVendorKey(field, official);
  if (exposed(decoded, key) || exposed(url, key)) throw new ModelProblem("厂商地址中不能包含密钥。");
  const name = compatibleModelText(body.displayName ?? previous?.name ?? "自定义模型", key, 80);
  if (!name) throw new ModelProblem("请填写有效的厂商名称。");
  const models = body.models ?? previous?.managed ?? [];
  if (!Array.isArray(models) || models.length > 64 || models.some(value => !compatibleModelText(value, key))) {
    throw new ModelProblem("最多指定 64 个模型，每个模型标识不能超过 200 字符。");
  }
  const wait = body.replyWaitMinutes === undefined ? previous?.replyWaitMinutes : body.replyWaitMinutes;
  if (wait != null && (typeof wait !== "number" || !Number.isInteger(wait) || wait < 1 || wait > 60)) {
    throw new ModelProblem("请将等待时间设为 1 到 60 分钟。");
  }
  const managed = [...new Set<string>(models.map(item => item.trim()))];
  for (const field of [name, ...managed]) guardVendorKey(field, official);
  return {
    id: previous?.id ?? "openai-compat-" + crypto.randomUUID(), name, url, key, managed,
    models: previous?.url === url && previous.key === key ? previous.models : [],
    replyWaitMinutes: wait ?? undefined,
  };
}

function requestInit(key: string, signal: AbortSignal, body?: string): RequestInit {
  // 显式构造请求，不继承配对票据、聊天标识、工具权限、用户 Cookie 或官方签名。
  return {
    method: body ? "POST" : "GET", signal, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
    headers: {
      ...(key ? { Authorization: "Bearer " + key } : {}),
      ...(body ? { "Content-Type": "application/json", Accept: "text/event-stream, application/json" } : { Accept: "application/json" }),
    },
    body,
  };
}

async function checked(response: Response) {
  if (response.ok && !response.redirected) return response;
  await response.body?.cancel().catch(() => {});
  if (response.redirected) throw new ModelProblem("已拒绝厂商地址重定向。", 502);
  throw failHttp(response.status);
}

export async function customModels(row: Vendor, fetcher: typeof fetch, signal: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000);
  const active = AbortSignal.any([signal, timeout]);
  try {
    active.throwIfAborted();
    const response = await checked(await fetcher(row.url + "/models", requestInit(row.key, active)));
    const raw = await readDeepSeekJson(response, 2 * 1024 * 1024, active);
    active.throwIfAborted();
    const rows = compatibleModelRows(raw, row.key);
    if (!rows?.length) throw new ModelProblem("未获得有效的模型列表，可以手动填写。", 502);
    return rows.map(item => {
      const input = item.input_modalities ?? object(item.architecture).input_modalities;
      return { id: item.id, label: item.name ?? item.id, image: Array.isArray(input) && input.includes("image") };
    });
  } catch (error) {
    if (signal.aborted) throw cancelled();
    if (timeout.aborted) throw new ModelProblem("获取模型列表超时，请稍后重试。", 504);
    if (error instanceof ModelProblem) throw error;
    throw new ModelProblem(NETWORK, 502);
  }
}

function imageUrl(blob: Blob, type: string, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => reader.abort();
    reader.onloadend = () => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) reject(cancelled());
      else if (typeof reader.result === "string") resolve(reader.result);
      else reject(new ModelProblem("无法读取图片，请重新添加。"));
    };
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    reader.readAsDataURL(blob.slice(0, blob.size, type));
  });
}

async function currentContent(input: PageChat, image: boolean) {
  if (!input.attachments.length) return input.text;
  const content: Record<string, unknown>[] = [];
  let size = 0;
  for (const { blob, name, mime } of input.attachments) {
    input.signal.throwIfAborted();
    size += blob.size;
    if (size > 20 * 1024 * 1024 || !blob.size) throw new ModelProblem("自定义渠道仅支持合计不超过 20 MiB 的非空附件。", 413);
    if (image && /^image\/(png|jpeg|webp|gif)$/i.test(mime)) {
      content.push({ type: "image_url", image_url: { url: await imageUrl(blob, mime, input.signal) } });
    } else if (/^text\//.test(mime) || /\.(?:md|txt|log|tsv|csv|json|xml|html|yaml|toml|js|tsx?|py|sql)$/i.test(name)) {
      if (blob.size > 1024 * 1024) throw new ModelProblem("自定义渠道每份文本附件不能超过 1 MiB。", 413);
      const bytes = await blob.arrayBuffer();
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { throw new ModelProblem("请使用 UTF-8 文本附件。"); }
      content.push({ type: "text", text: "附件 " + name + "\n" + text });
    } else {
      throw new ModelProblem("当前模型未声明支持这种附件，请选择官方渠道或支持该类型的模型。");
    }
  }
  if (input.text) content.push({ type: "text", text: input.text });
  return content;
}

// 分片中若带有密钥开头，等下一片到达后再显示，避免把厂商回显的值拆开写进聊天。
function safeDeltas(key: string, output: (value: string) => void) {
  let pending = "";
  return (value: string, done = false) => {
    let text = pending + value;
    if (key) text = text.replaceAll(key, "〔已隐藏密钥〕");
    let end = text.length;
    if (!done && key) {
      for (let size = Math.min(text.length, key.length - 1); size > 0; size--) {
        if (text.endsWith(key.slice(0, size))) { end -= size; break; }
      }
    }
    pending = text.slice(end);
    if (end) output(text.slice(0, end));
  };
}

export async function customChat(row: Vendor, input: PageChat, fetcher: typeof fetch, official: string) {
  const { signal, selection: { model } } = input;
  if (!customInstance(row).models.options.some(m => m.id === model)) throw new ModelProblem("请重新选择当前厂商的模型。", 409);
  const content = await currentContent(input, !!row.models.find(value => value.id === model)?.image);
  const messages = [
    ...(input.system ? [{ role: "system", content: input.system }] : []),
    ...input.history.filter(m => m.text.trim()).map(item => ({ role: item.role, content: item.text })),
    { role: "user", content },
  ];
  const body = JSON.stringify({ model, messages, stream: true });
  for (const part of [row.url, row.key, body]) guardVendorKey(part, official);
  const deadline = new AbortController();
  const active = AbortSignal.any([signal, deadline.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const activity = () => {
    clearTimeout(timer);
    timer = setTimeout(() => deadline.abort(), (row.replyWaitMinutes ?? 2) * 60_000);
  };
  const text = safeDeltas(row.key, input.onText);
  const thinking = safeDeltas(row.key, input.onThinking);
  const invalid = () => new ModelProblem("厂商返回了无效的聊天内容。", 502);
  const receive = (part: unknown) => {
    const chunk = object(part);
    if (chunk.error || !Array.isArray(chunk.choices)) throw invalid();
    const usage = object(chunk.usage);
    if (Number.isSafeInteger(usage.prompt_tokens) && Number.isSafeInteger(usage.completion_tokens)) {
      input.onUsage?.({ inputTokens: Number(usage.prompt_tokens), outputTokens: Number(usage.completion_tokens) });
    }
    const choice = object(chunk.choices[0]);
    const delta = object(choice.delta ?? choice.message);
    if (delta.tool_calls || delta.function_call || ["tool_calls", "function_call", "content_filter"].includes(String(choice.finish_reason))) {
      throw new ModelProblem("当前厂商要求额外的工具或拒绝了本轮消息。", 409);
    }
    const thoughts = delta.reasoning_content ?? delta.reasoning;
    if (typeof thoughts === "string") thinking(thoughts);
    if (typeof delta.content === "string") text(delta.content);
  };
  let connected = false;
  try {
    active.throwIfAborted();
    activity();
    const result = await checked(await fetcher(row.url + "/chat/completions", requestInit(row.key, active, body)));
    connected = true;
    const type = result.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (type === "application/json") {
      receive(await readDeepSeekJson(result, 8 * 1024 * 1024, active));
    } else if (type === "text/event-stream" && result.body) {
      let done = false;
      for await (const { event, data } of readDeepSeekFrames(result.body, active, activity)) {
        if (event === "error") throw invalid();
        if (data.trim() === "[DONE]") { done = true; break; }
        if (data.trim()) receive(JSON.parse(data));
      }
      if (!done) throw new ModelProblem("连接中断，未收到厂商的结束标记。", 502);
    } else {
      await result.body?.cancel().catch(() => {});
      throw invalid();
    }
    active.throwIfAborted();
    thinking("", true);
    text("", true);
  } catch (error) {
    if (signal.aborted) throw cancelled();
    if (deadline.signal.aborted) throw new ModelProblem("等待厂商回复超时，请稍后重试。", 504);
    if (error instanceof ModelProblem) throw error;
    throw connected ? invalid() : new ModelProblem(NETWORK, 502);
  } finally {
    clearTimeout(timer);
  }
}
