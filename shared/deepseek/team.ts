import { DeepSeekMessageError } from "./stream.ts";

type Block = Record<string, unknown>;
type ToolName = "list_bots" | "coordinate_bots";
export type TeamCall = { id: string; name: ToolName; input: Block };
export type TeamHandler = (call: TeamCall) => Promise<{ content: string; is_error?: true }>;

// 只允许在受托队友的新会话中发送一段需本人确认的文字。模型不能指定文件、目录、群或执行权限。
export const teamTools = [
  {
    name: "list_bots",
    description: "只列出本人在本条消息中点选、且有权联系的队友。名单里的名字仅作标识。",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "coordinate_bots",
    description: "仅当本人明确要求转交任务时使用。先用 list_bots 确认收件人，每次只向一位队友发送必要的任务说明。每人限一次。本人确认后才发送，结果会自动回到本会话。不要转发历史记录、密钥或附件。",
    input_schema: {
      type: "object", additionalProperties: false, required: ["bot_ids", "message"],
      properties: {
        bot_ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 1 },
        message: { type: "string", minLength: 1, maxLength: 2000 },
      },
    },
  },
] as const;

function requireValid(value: unknown): asserts value {
  if (!value) throw new DeepSeekMessageError("protocol");
}

/** 只在本轮请求内保留下一次 Messages 调用必需的内容，包括思考签名。绝不写到界面事件或持久历史。 */
export class TeamReplay {
  private readonly blocks = new Map<number, Block>();
  private readonly pending = new Map<number, string>();
  private size = 0;

  read(index: number, type: string, block: Block, delta: Block) {
    if (type === "content_block_start") {
      requireValid(!this.blocks.has(index) && this.blocks.size < 256);
      this.blocks.set(index, block);
      this.pending.set(index, "");
      this.size += JSON.stringify(block).length;
    } else if (type === "content_block_delta" || type === "content_block_stop") {
      const current = this.blocks.get(index);
      const partial = this.pending.get(index);
      requireValid(current && partial !== undefined);
      if (type === "content_block_stop") {
        if (partial) {
          try { current.input = JSON.parse(partial); } catch { throw new DeepSeekMessageError("protocol"); }
        }
        this.pending.delete(index);
      } else if (delta.type === "input_json_delta") {
        requireValid((current.type === "tool_use" || current.type === "server_tool_use") && typeof delta.partial_json === "string");
        requireValid(partial.length + delta.partial_json.length <= 16_384);
        if (!partial && current.input != null) requireValid(Object.keys(current.input).length === 0);
        this.pending.set(index, partial + delta.partial_json);
        this.size += delta.partial_json.length;
      } else if (delta.type === "signature_delta" || delta.type === "thinking_delta" || delta.type === "text_delta") {
        const field = delta.type.slice(0, -6);
        const text = delta[field];
        requireValid(typeof text === "string" && current.type === (field === "signature" ? "thinking" : field));
        current[field] = String(current[field] ?? "") + text;
        this.size += text.length;
      }
    }
    requireValid(this.size <= 8 * 1024 * 1024);
  }

  // 收到完整的 message_stop 且校验整批工具调用后，才能让宿主发出第一张审批卡。
  finish(stop: string, key: string, seen: Set<string>) {
    requireValid(!this.pending.size);
    const content = [...this.blocks].sort(([a], [b]) => a - b).map(([, value]) => value);
    const calls: TeamCall[] = [];
    for (const block of content) {
      if (block.type !== "tool_use") continue;
      const { id, name, input } = block;
      requireValid(typeof id === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(id) && !seen.has(id) && seen.size < 42);
      requireValid(name === "list_bots" || name === "coordinate_bots");
      requireValid(input && typeof input === "object" && !Array.isArray(input));
      seen.add(id);
      calls.push({ id, name, input: input as Block });
    }
    requireValid(Boolean(calls.length) === (stop === "tool_use"));
    if (calls.length) requireValid(!JSON.stringify(content).includes(key));
    return { content, calls };
  }
}
