import { useEffect, useState } from "react";
import { BotAvatar, MausAvatar } from "@/components/Avatar";
import { brand, productName } from "@/lib/brand";
import { ConnectAiPlaceContext, useConnectAiSteps } from "@/lib/connect-ai-events";
import { DEFAULT_BOT_NAME, myDefaultBot, useViewerEmail } from "@/lib/default-bot";
import { PRIVACY_DOCS_URL } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import { aiWorks } from "@/lib/onboarding";
import type { InstanceInfo } from "@/state/store";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { freeFallback } from "../../../shared/ai-ranking";
import { ConnectAiDialog } from "./ConnectAi";
import { DeepSeekConnection, type ConnectionStatus } from "./DeepSeekConnection";
import { aiRuns, useWelcomeAi } from "./welcome-ai";
import { isLocalPages, openPagesPairing } from "../../pages-pair/client";

const MASCOT_SIZE = 72;

/** 保留现有已配置的实例。单纯安装了工作引擎时仍需先接入一个聊天渠道。 */
export const aiReadyForChat = (instance: InstanceInfo): boolean => aiRuns(instance) && !freeFallback(instance) && instance.aiTest !== "failed";

export function FirstAiScreen({ onConnected, onLater, usageData, onUsageData }: {
  onConnected: () => void; onLater: () => void; usageData: boolean | null; onUsageData: (on: boolean) => void;
}) {
  const state = useStoreSelector((s) => ({ bots: s.bots, instances: s.instances }), sameFields);
  const maus = myDefaultBot(state.bots, useViewerEmail());
  const [dialog, setDialog] = useState(false);
  const [status, setStatus] = useState<ConnectionStatus>("idle");
  const tested = useWelcomeAi(state.instances);
  const ready = aiWorks(tested);
  const step = useConnectAiSteps("meet");
  useEffect(() => {
    if (state.instances.length) step("opened", { aiReady: ready });
  }, [state.instances.length, ready, step]);
  // 宿主可能先广播密钥已就绪，再返回保存默认模型的结果。此时由表单确认完成。
  const autoConnect = ready && (status === "idle" || (status === "failed" && tested?.instance.driverKind === "openai-compat"));
  useEffect(() => {
    if (autoConnect) onConnected();
  }, [autoConnect, onConnected]);
  const logo = brand().logo;
  return (
    <ConnectAiPlaceContext.Provider value="meet">
      <div className="flex min-h-full w-full flex-col items-center justify-center px-4 py-12 text-center">
        <span className="flex shrink-0" style={{ width: MASCOT_SIZE, height: MASCOT_SIZE }}>
          {logo ? (
            <img src={logo} alt="" width={MASCOT_SIZE} height={MASCOT_SIZE} className="size-full object-contain" />
          ) : maus ? (
            <BotAvatar bot={maus} size={MASCOT_SIZE} />
          ) : (
            <MausAvatar color="chrome" size={MASCOT_SIZE} label={DEFAULT_BOT_NAME} />
          )}
        </span>
        <h1 id="welcome-title" className="mt-6 max-w-[560px] text-[28px] font-normal leading-[34px] tracking-[-0.02em] text-ink">
          {t("onboarding.welcome.title", { app: productName() })}
        </h1>
        <p className="mt-2 max-w-[420px] text-[14px] leading-5 text-ink-secondary">{t("onboarding.welcome.connect")}</p>
        <div data-first-ais="" className="mt-8 flex w-[320px] max-w-full flex-col items-center gap-2">
          <DeepSeekConnection onReady={onConnected} onStatus={setStatus} />
        </div>
        <p className="mt-3 text-[13px] leading-[18px] text-ink-secondary">
          {isLocalPages() && <>
            <button type="button" data-pages-welcome-pair="" disabled={status === "checking"}
              onClick={() => { onLater(); openPagesPairing(); }}
              className="rounded text-accent-text transition-colors hover:underline">配对个人服务</button>
            <span aria-hidden="true"> · </span>
          </>}
          <button type="button" disabled={status === "checking"} onClick={() => setDialog(true)} className="rounded transition-colors hover:text-ink">{t("onboarding.meet.otherWays")}</button>
          <span aria-hidden="true"> · </span>
          <button type="button" data-welcome-later="" onClick={() => { step("later"); onLater(); }} className="rounded transition-colors hover:text-ink">{t("onboarding.meet.setupLater")}</button>
        </p>
        {usageData !== null && <label className="mt-8 flex max-w-[420px] cursor-pointer items-start gap-2 text-left text-[12px] leading-[18px] text-ink-secondary">
          <input type="checkbox" data-welcome-usage-data="" checked={usageData} onChange={(event) => onUsageData(event.target.checked)} className="mt-0.5 size-3.5 shrink-0 accent-accent" />
          <span>
            {t("onboarding.welcome.usageData")}{" · "}
            <a href={PRIVACY_DOCS_URL} target="_blank" rel="noopener noreferrer" className="text-accent-text hover:underline">{t("onboarding.welcome.usageDataLink")}</a>
          </span>
        </label>}
        {dialog && <ConnectAiDialog customOnly tested={tested} onChoose={onConnected} onClose={() => setDialog(false)} />}
      </div>
    </ConnectAiPlaceContext.Provider>
  );
}
