import { useState } from "react";
import { Check, RefreshCw, X } from "lucide-react";
import { OtherOpenAiCompatServers } from "@/components/OpenAiCompatServerList";
import { useConnectAiPlace, useDialogOpened } from "@/lib/connect-ai-events";
import { t } from "@/lib/i18n";
import { engineDisplayName } from "@/lib/engine-name";
import { aiWorks } from "@/lib/onboarding";
import { useStoreActions } from "@/state/store-select";
import { DeepSeekConnection, type ConnectionStatus } from "./DeepSeekConnection";
import type { WelcomeAiNow } from "./welcome-ai";

interface ConnectAiProps {
  hosted?: boolean;
  tested: WelcomeAiNow | null;
  /** 欢迎页已经有官方密钥输入框，弹窗只展示自定义渠道。 */
  customOnly?: boolean;
  onChoose?: (instanceId: string) => void;
}

/** 聊天只连接模型。工作引擎由宿主在工作入口安装并复用所选模型。 */
export function ConnectAi({ hosted = false, tested, customOnly = false, onChoose }: ConnectAiProps) {
  const { refreshInstances } = useStoreActions();
  const [checking, setChecking] = useState(false);
  const [status, setStatus] = useState<ConnectionStatus>("idle");
  const [failed, setFailed] = useState(false);
  const connected = status === "idle" && tested && aiWorks(tested) ? tested.instance : undefined;
  const refresh = async () => {
    if (checking) return;
    setChecking(true);
    try {
      await refreshInstances({ reportErrors: true });
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="flex w-full flex-col gap-3">
      {connected && (
        <p role="status" data-ai-connected className="animate-rise flex items-center gap-2 text-[14px] text-success">
          <Check size={15} strokeWidth={2.5} aria-hidden="true" />
          {t("onboarding.engines.connected", { name: engineDisplayName(connected) })}
        </p>
      )}
      {!hosted && !customOnly && !connected && (
        <div className="flex justify-center" data-ai-recommended="deepseekOfficial">
          <DeepSeekConnection onStatus={setStatus} onReady={(id) => onChoose?.(id)} />
        </div>
      )}
      {hosted && !connected && <p className="text-[13px] text-ink-secondary">请联系管理员连接模型。</p>}
      {!hosted && <div className="w-full rounded-2xl bg-card p-4 text-left"><OtherOpenAiCompatServers onboarding /></div>}
      {(failed || tested?.state === "failed") && <p data-ai-silent="" role="alert" className="text-[13px] text-danger">{t("onboarding.engines.error")}</p>}
      <button type="button" onClick={() => void refresh()} disabled={checking || status === "checking"}
        className="flex items-center gap-1.5 self-start rounded-full px-2 py-1 text-[12px] text-ink-secondary transition-colors hover:bg-ink/[0.04] hover:text-ink disabled:opacity-50">
        <RefreshCw size={12} className={checking ? "animate-spin" : ""} />
        {checking ? t("common.checking") : t("common.checkAgain")}
      </button>
    </div>
  );
}

export function ConnectAiDialog({ hosted = false, tested, customOnly, onChoose, onClose }: ConnectAiProps & { onClose: () => void }) {
  useDialogOpened(useConnectAiPlace());
  return (
    <div
      className="ui-scrim fixed inset-0 z-[60] flex items-center justify-center p-4"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="connect-ai-title"
        data-connect-ai=""
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }}
        className="ui-modal animate-pop-in flex max-h-[min(640px,calc(100vh-32px))] w-[440px] max-w-full flex-col overflow-hidden text-left"
      >
        <div className="flex h-[52px] shrink-0 items-center justify-between pl-4 pr-3">
          <h2 id="connect-ai-title" className="text-[14px] font-semibold leading-[22px] text-ink">{t(customOnly ? "onboarding.meet.otherWays" : "onboarding.meet.connectAi")}</h2>
          <button type="button" autoFocus onClick={onClose} aria-label={t("common.close")} title={t("common.close")}
            className="flex size-7 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink">
            <X size={16} />
          </button>
        </div>
        <div className="ui-modal-divider shrink-0" />
        <div className="min-h-0 overflow-y-auto p-4 [scrollbar-width:thin]">
          <ConnectAi hosted={hosted} tested={tested} customOnly={customOnly} onChoose={(id) => { onChoose?.(id); onClose(); }} />
        </div>
      </div>
    </div>
  );
}
