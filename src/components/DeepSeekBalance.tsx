import { RefreshCw, Wallet } from "lucide-react";
import { useDeepSeekBalance } from "@/hooks/use-deepseek-balance";
import { cn } from "@/lib/cn";
import { SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";

const clock = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const title = "DeepSeek 官方余额";

export function DeepSeekBalance({ revision }: { revision?: string }) {
  return revision ? <AccountBalance key={revision} revision={revision} /> : null;
}

function AccountBalance({ revision }: { revision: string }) {
  const { data, busy, error, refresh } = useDeepSeekBalance(revision);
  const amounts = data?.accounts.map(({ currency, total }) => `${currency} ${total}`) ?? [];
  const status = error ? (data ? "余额已过期" : "查询失败") : data ? (data.available ? "账户可用" : "账户不可用") : "正在查询";
  const updated = data && `上次更新于${clock.format(data.checkedAt)}`;
  const summary = [title, ...amounts, status, updated, error].filter(Boolean).join("，");
  const items: SidebarMenuItem[] = data?.accounts.map(({ currency, granted, toppedUp }, index) => ({
    key: currency,
    heading: index === 0 ? `${title} · ${status}` : undefined,
    separatorBefore: index > 0,
    label: amounts[index]!,
    subtitle: `充值余额  ${toppedUp ?? "暂无数据"}`,
    note: `赠金余额  ${granted ?? "暂无数据"}`,
    wrap: true,
    disabled: true,
    onSelect: () => {},
  })) ?? [];
  if (error) items.push({
    key: "error", heading: data ? undefined : title, label: error, wrap: true, disabled: true, onSelect: () => {},
  });
  items.push({
    key: "balance-refresh", label: busy ? "正在刷新余额" : "刷新余额", disabled: busy,
    icon: <RefreshCw size={14} aria-hidden="true" className={cn(busy && "motion-safe:animate-spin")} />,
    subtitle: updated, separatorBefore: items.length > 0, keepOpen: true, onSelect: refresh,
  });
  const current = data?.accounts[0];
  const sign = current?.currency === "CNY" ? "¥" : current?.currency === "USD" ? "$" : `${current?.currency} `;
  return (
    <SidebarPopoverMenu
      items={items}
      ariaLabel={title}
      triggerTitle={summary}
      triggerLabel={summary}
      triggerTour="deepseek-balance"
      align="end"
      width={264}
      triggerClassName={cn(
        "inline-flex h-8 max-w-32 items-center gap-1 rounded-full px-2 text-[12px] tabular-nums hover:bg-ink/[0.06] focus-visible:bg-ink/[0.06] aria-expanded:bg-ink/[0.06] touch:h-9",
        error || data?.available === false ? "text-warning" : "text-ink-secondary",
      )}
      renderTrigger={() => (
        <>
          <Wallet className="size-4 shrink-0" aria-hidden="true" />
          <span className="truncate max-md:hidden">{current ? `${sign}${current.total}` : "余额"}</span>
          {amounts.length > 1 && <span className="text-[11px] max-md:hidden">+${amounts.length - 1}</span>}
          {error && <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />}
        </>
      )}
    />
  );
}
