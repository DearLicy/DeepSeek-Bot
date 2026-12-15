import type { Bot, InstanceInfo, ModelSelection } from "@/state/store";
import { defaultBotPerson, viewersDefaultBot } from "../../shared/default-bot";
import { DEEPSEEK_ROLES } from "../../shared/deepseek-roles";

export { DEEPSEEK_ROLES };

export const isDeepSeekRole = (id: string | undefined) => DEEPSEEK_ROLES.some(role => role.id === id);

/** 只查当前可见的名册，不更改同名助手的设置、记忆或权限。 */
export function existingDeepSeekRole(id: string | undefined, bots: readonly Bot[], viewer?: string | null): Bot | undefined {
  const role = DEEPSEEK_ROLES.find(item => item.id === id);
  if (!role) return;
  const visible = bots.filter(bot => !bot.hidden && !bot.movedTo && (!defaultBotPerson(bot) || defaultBotPerson(bot) === viewer?.trim().toLowerCase()));
  const own = id === "assistant" ? viewersDefaultBot(visible, viewer) : undefined;
  return own ?? visible.find(bot => bot.name?.trim().toLowerCase() === role.name.toLowerCase());
}

/** 只复制当前会话的模型选择。审批、工作区和应用权限继续使用原生新建设置。 */
export function roleModel(selected: Bot | undefined, instances: readonly InstanceInfo[]): ModelSelection | undefined {
  if (!selected || selected.hidden || selected.movedTo) return;
  const chosen = selected.tasks?.find(task => task.threadId === selected.threadId)?.modelSelection ?? selected.modelSelection;
  if (!chosen?.instanceId || !chosen.model) return;
  const instance = instances.find(item => item.instanceId === chosen.instanceId);
  if (!instance || instance.policy || instance.snapshot.state !== "available" || (instance.access !== "custom" && instance.snapshot.authenticated === false)) return;
  if (instance.instanceId !== "deepseekOfficial" && instance.driverKind !== "openai-compat") return;
  const { instanceId, model, effort, variant, webSearch } = chosen;
  return { instanceId, model, ...(effort && { effort }), ...(variant && { variant }), ...(webSearch !== undefined && { webSearch }) };
}
