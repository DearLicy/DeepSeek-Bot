import { useCallback } from "react";
import { engineReady } from "@/components/EngineLibrary";
import type { ConnectAiPlace } from "@/lib/analytics-allowlist";
import { chatChannel, welcomeAi } from "@/lib/onboarding";
import type { InstanceInfo } from "@/state/store";
import { useStoreActions } from "@/state/store-select";

/** 仅当宿主认为实例就绪，并有模型可选时，才能进入聊天。 */
export const aiRuns = (instance: InstanceInfo) =>
  engineReady(instance) && Boolean(instance.models.default.trim() || instance.models.options.some((option) => option.id.trim()));

export type WelcomeAiNow = NonNullable<ReturnType<typeof welcomeAi<InstanceInfo>>> & {
  error?: string;
  reason?: string;
  retry(): void;
};

/** 只读原版实例状态。首次使用、打开连接窗口和手动刷新均不发送计费测试消息。 */
export function useWelcomeAi(instances: readonly InstanceInfo[], enabled = true, chosen: string | null = null,
  _place: ConnectAiPlace | null = null): WelcomeAiNow | null {
  const { refreshInstances } = useStoreActions();
  const retry = useCallback(() => {
    if (enabled) void refreshInstances();
  }, [enabled, refreshInstances]);
  const found = welcomeAi(instances.filter(chatChannel), aiRuns, (instance) => instance.aiTest ?? "untestable",
    (instance) => instance.instanceId === chosen);
  if (!found) return null;
  return { ...found, retry, ...(found.state === "failed" ? { reason: found.instance.aiTestReason } : {}) };
}
