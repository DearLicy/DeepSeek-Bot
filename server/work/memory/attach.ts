// DSH 的原生用户消息和历史保持原样。只在发给已选模型的请求上附加本次允许的参考资料。
export function attachWorkNotes(wire: "chat" | "messages" | "responses", body: Record<string, unknown>, notes: string) {
  if (!notes) return;
  if (wire === "messages") {
    const input = body.system;
    body.system = Array.isArray(input) ? [...input, { type: "text", text: notes }] : (typeof input === "string" ? input : "") + notes;
  } else if (wire === "chat" && Array.isArray(body.messages)) {
    const [first, ...rest] = body.messages;
    const initial = first?.role === "system" ? first : undefined;
    const content = initial?.content;
    const system = { ...initial, role: "system", content: Array.isArray(content)
      ? [...content, { type: "text", text: notes }] : (typeof content === "string" ? content : "") + notes };
    body.messages = initial ? [system, ...rest] : [system, ...body.messages];
  } else if (wire === "responses") {
    body.instructions = (typeof body.instructions === "string" ? body.instructions : "") + notes;
  }
}
