import { z } from "zod";
import { teamTools, type TeamHandler } from "../../shared/deepseek/team.ts";
import { allowsTool } from "../../shared/tool-scope.ts";
import { newId, type ProviderAdapter, type RuntimeEventBase, type RuntimeEventListener, type SendTurnInput } from "../contracts.ts";
import { redactSecretsInText } from "../redact.ts";
import { agentsMcp, agentsToolList } from "./agents-mcp.ts";
import { harnessClientFromEnv } from "./agents-client.ts";

const delivery = z.strictObject({ bot_ids: z.tuple([z.string()]), message: z.string().trim().min(1).max(2000) });
const failure = (content: string) => ({ is_error: true as const, content });
const received = z.object({ result: z.object({ isError: z.literal(false) }) });
const roster = z.object({ bots: z.array(z.object({ id: z.string(), name: z.string() })) });
type Pending = { threadId: string; settle: (choice: "allow" | "deny" | "cancel") => void };

/** 只持有当前实例等待确认的卡片。消息 ID 来自宿主，模型生成的工具 ID 永远不能用来批准。 */
export function createDeepSeekTeam(emit: RuntimeEventListener) {
  const cards = new Map<string, Pending>();
  const respondToRequest: ProviderAdapter["respondToRequest"] = async (threadId, requestId, { behavior }) => {
    const card = cards.get(requestId);
    if (!card || card.threadId !== threadId || behavior === "answer") return "unavailable";
    card.settle(behavior);
    return behavior === "allow" ? "allowed-once" : "rejected";
  };
  const grant = (turn: SendTurnInput, base: () => RuntimeEventBase, signal: AbortSignal, key: string): TeamHandler | undefined => {
    const grant = turn.deepseekTeam;
    if (!grant?.messageId || !turn.botId || turn.guestConfined || turn.linkLimited || turn.ephemeral) return;
    const { env } = grant;
    if (env.OMB_BOT_ID !== turn.botId || env.OMB_THREAD_ID !== turn.threadId || env.OMB_ROOM === "1" ||
        !env.OMB_COMMS_TOKEN || !/^http:\/\/127\.0\.0\.1:\d+$/.test(env.OMB_HARNESS_URL ?? "")) return;
    const { available } = agentsToolList(env);
    const allowed = (name: string, args?: unknown) => available.some(item => item.name === name) &&
      allowsTool(turn.toolScope, { kind: "mcp", server: "agents", name }, args);
    if (!teamTools.every(tool => allowed(tool.name))) return;
    const safe = (text: string) => !text.includes(key) && !text.includes(env.OMB_COMMS_TOKEN!) &&
      !/[\p{Cf}]/u.test(text) && redactSecretsInText(text, turn.botId) === text;
    // 再次投影，避免宿主对象上的其他属性随名单进入模型请求。
    const peers = grant.peers.filter(({ id, name }) => id !== turn.botId && safe(id) && safe(name))
      .map(({ id, name }) => ({ id, name }));
    if (!peers.length || peers.length > 20) return;
    const host = harnessClientFromEnv(env);
    const mcp = agentsMcp(env);
    const attempted = new Set<string>();
    const ask = (summary: string) => new Promise<boolean>(resolve => {
      const requestId = newId();
      const cancel = () => settle("cancel");
      const settle: Pending["settle"] = choice => {
        if (!cards.delete(requestId)) return;
        signal.removeEventListener("abort", cancel);
        resolve(choice === "allow");
        emit({ ...base(), type: "request.resolved", requestId, behavior: choice === "allow" ? "allow" : "deny",
          source: choice === "cancel" ? "unavailable" : "user" });
      };
      cards.set(requestId, { threadId: turn.threadId, settle });
      signal.addEventListener("abort", cancel, { once: true });
      emit({ ...base(), type: "request.opened", requestId, requestType: "permission", requiresExplicitApproval: true,
        tool: "转交给队友", summary });
    });
    const reachable = async () => {
      const data = await host.api("/api/internal/agents?self=" + encodeURIComponent(env.OMB_BOT_ID!), {
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      });
      const { bots } = roster.parse(data);
      return peers.filter(peer => bots.some(bot => bot.id === peer.id && bot.name === peer.name));
    };
    return async ({ name, input }) => {
      signal.throwIfAborted();
      if (!allowed(name, input)) return failure("本轮没有这项权限。");
      try {
        // 与 list_bots 使用同一宿主名册，只返回本人点选的对象，不读取其他成员的描述、目录或模型。
        if (name === "list_bots" && !Object.keys(input).length) {
          return { content: JSON.stringify({ bots: await reachable() }) };
        }
        const parsed = delivery.safeParse(input);
        if (name !== "coordinate_bots" || !parsed.success) return failure("每次只能向一位队友发送一段文字。");
        const { bot_ids, message } = parsed.data;
        const [id] = bot_ids;
        const peer = peers.find(item => item.id === id);
        if (!peer || !safe(message) || /<attached-(?:file|image)\b/i.test(message)) return failure("收件人或内容超出授权范围。");
        if (attempted.has(id)) return failure("本次已经处理过这位队友，不再重复转交。");
        attempted.add(id);
        const summary = "向「" + peer.name + "」的新会话发送以下文字，不共享目录或附件。\n\n" + message;
        if (!await ask(summary)) return failure("本人未批准转交，未发送。");
        signal.throwIfAborted();
        if (!(await reachable()).some(item => item.id === id)) return failure("成员或权限已变更，未发送。");
        signal.throwIfAborted();
        const args = { bot_ids, message, thread: "new", in_my_folder: false, reply: "resume" };
        if (!allowed(name, args)) return failure("本轮没有这项权限。");
        const answer = await mcp({ jsonrpc: "2.0", id: newId(), method: "tools/call", params: { name, arguments: args } });
        // 原回执可能包含内部路径和完整的服务端错误，模型只需要知道是否提交成功。
        if (received.safeParse(answer).success) return { content: "已提交，待队友完成后会回复本会话。请勿重发或假定已完成。" };
      } catch {
        signal.throwIfAborted();
      }
      return failure("无法确认本次操作，请查看会话记录，不要重发。");
    };
  };
  return { grant, respondToRequest };
}
