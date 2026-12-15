import { Brain, Globe } from "lucide-react";
import { cn } from "@/lib/cn";
import type { Bot, InstanceInfo, ModelSelection } from "@/state/store";
import { allowsTool } from "../../shared/tool-scope";
import { offeredEffortLevels } from "../../shared/wire";

interface Props {
  bot: Pick<Bot, "modelSelection" | "toolScope" | "busy">;
  instance?: InstanceInfo;
  phone?: boolean;
  onPick: (selection: ModelSelection) => void;
}

/** 直接读写原生会话选择。思考档位仍可在模型菜单里调节。 */
export function DeepSeekChatControls({ bot, instance, phone, onPick }: Props) {
  const { instanceId, model, effort, webSearch } = bot.modelSelection;
  if (instanceId !== "deepseekOfficial" || instance?.instanceId !== instanceId || instance.driverKind !== instanceId) return null;
  const levels = offeredEffortLevels(instance, model);
  const enabled = levels.includes("high") ? "high" : levels.find(level => level !== "none");
  const thinking = Boolean(effort && effort !== "none");
  const searchAllowed = allowsTool(bot.toolScope, { kind: "native", name: "deepseek_web_search" });
  const unavailable = Boolean(instance.policy || instance.snapshot.state !== "available");
  const label = (action: string) => bot.busy ? action + "，下条消息生效" : action;
  const style = (on: boolean) => cn(
    "inline-flex shrink-0 items-center justify-center gap-1 rounded-full font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50",
    phone ? "h-8 px-2.5 text-[13px]" : "size-7 text-[12px] @min-[540px]/composer:w-auto @min-[540px]/composer:px-2",
    on ? "bg-accent/10 text-accent-text hover:bg-accent/15" : "bg-ink/[0.06] text-ink-secondary hover:bg-ink/[0.09] hover:text-ink",
  );
  const caption = phone ? undefined : "hidden @min-[540px]/composer:inline";
  return (
    <div role="group" aria-label="DeepSeek 聊天选项" data-deepseek-controls="" className={cn("flex shrink-0 items-center gap-1", phone && "mb-2 gap-2")}>
      <button type="button" data-deepseek-thinking="" aria-label="深度思考" aria-pressed={thinking}
        disabled={unavailable || (!thinking && !enabled)}
        className={style(thinking)}
        title={thinking ? label("关闭深度思考") : enabled ? label("开启深度思考，档位可在模型菜单调整") : "当前模型没有可用的思考档位"}
        onClick={() => onPick({ instanceId, model, effort: thinking ? "none" : enabled, ...(webSearch ? { webSearch: true } : {}) })}>
        <Brain size={15} aria-hidden="true" /><span className={caption}>思考</span>
      </button>
      <button type="button" data-deepseek-search="" aria-label="联网搜索" aria-pressed={webSearch === true && searchAllowed}
        disabled={unavailable || !searchAllowed}
        className={style(webSearch === true && searchAllowed)}
        title={searchAllowed ? label(webSearch ? "关闭联网搜索" : "开启联网搜索") : "此助手未获准使用联网搜索"}
        onClick={() => onPick({ instanceId, model, ...(effort ? { effort } : {}), ...(!webSearch ? { webSearch: true } : {}) })}>
        <Globe size={15} aria-hidden="true" /><span className={caption}>联网</span>
      </button>
    </div>
  );
}
