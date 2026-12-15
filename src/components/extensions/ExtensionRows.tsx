import { useEffect, useRef, type ReactNode } from "react";
import { ChevronLeft, Loader2, Puzzle, Server, Users } from "lucide-react";
import { cn } from "@/lib/cn";

export const inputStyle = "w-full min-w-0 rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] text-ink outline-none focus-visible:ring-1 focus-visible:ring-accent";
export const compact = "inline-flex min-h-7 shrink-0 items-center justify-center gap-1.5 rounded-full bg-control/80 px-3 py-1 text-[13px] font-medium text-ink transition-colors hover:bg-raised-hover disabled:opacity-50";
export const linkButton = "rounded-md px-1.5 py-1 text-[13px] font-medium text-accent-text hover:bg-control disabled:opacity-50";
export const primary = "ui-button ui-button-primary rounded-full disabled:opacity-50";

export function matches(search: string, ...terms: Array<string | undefined>) {
  const text = terms.filter(Boolean).join(" ").toLowerCase();
  return search.toLowerCase().trim().split(/\s+/).every(word => text.includes(word));
}

export function ExtensionTile({ name, description, version, kind, action, onClick, disabled, id }: {
  name: string; description: string; version?: string; kind?: "native" | "team"; action: string;
  onClick: () => void; disabled: boolean; id: string;
}) {
  const Icon = kind === "native" ? Server : kind === "team" ? Users : Puzzle;
  return (
    <button type="button" data-extension-tile={id} onClick={onClick} disabled={disabled}
      className="flex min-w-0 items-center gap-3 rounded-xl px-2 py-2 text-left transition-colors hover:bg-raised/40 focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-50">
      <span className={cn("grid size-10 shrink-0 place-items-center rounded-lg bg-control", kind === "native" ? "text-ink" : "text-accent-text")}>
        <Icon size={19} aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-baseline gap-x-1.5 text-[14px] font-semibold leading-5 text-ink">
          <span className="break-words [overflow-wrap:anywhere]">{name}</span>
          {version && <span className="text-[11px] font-normal text-ink-secondary">{version}</span>}
        </span>
        <span className="block truncate text-[13px] leading-[18px] text-ink-secondary" title={description}>{description}</span>
      </span>
      <span className={compact}>{action}</span>
    </button>
  );
}

export function ExtensionNotice({ busy, error, retry, children }: { busy?: boolean; error?: string; retry?: () => void; children?: ReactNode }) {
  if (!busy && !error && !children) return null;
  return (
    <div role={error ? "alert" : "status"} className={cn("my-2 flex flex-wrap items-center gap-2 rounded-xl px-3 py-2 text-[13px]",
      error ? "bg-warning/10 text-warning" : "bg-control/50 text-ink-secondary")}>
      {busy && <Loader2 className="shrink-0 animate-spin" size={15} aria-hidden="true" />}
      <span className="min-w-0 flex-1 break-words">{error || children || "正在加载…"}</span>
      {error && retry && <button type="button" onClick={retry} disabled={busy} className={compact}>刷新</button>}
    </div>
  );
}

export function Details({ title, onBack, children, busy }: {
  title: string; onBack: () => void; children: ReactNode; busy?: boolean;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
    heading.current?.scrollIntoView?.({ block: "nearest" });
  }, [title]);
  return (
    <section className="flex min-w-0 flex-col gap-3 px-1 py-1 text-[13px] leading-5 [overflow-wrap:anywhere]"
      onKeyDown={event => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onBack();
      }}>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy} onClick={onBack} className={cn(compact, "ps-1.5")}><ChevronLeft aria-hidden="true" size={14} />返回</button>
        <h3 ref={heading} tabIndex={-1} className="min-w-0 flex-1 text-[15px] font-semibold text-ink outline-none">{title}</h3>
      </div>
      {children}
    </section>
  );
}

export function Fact({ name, children }: { name: string; children?: ReactNode }) {
  if (children === undefined || children === null || children === "") return null;
  return <div className="grid min-w-0 grid-cols-[5em_minmax(0,1fr)] gap-2 py-0.5"><dt className="text-ink-secondary">{name}</dt>
    <dd className="min-w-0 whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{children}</dd></div>;
}

export function Prompt({ children }: { children: ReactNode }) {
  return <div className="max-h-64 overflow-auto whitespace-pre-wrap rounded-xl bg-control/50 px-3 py-2 text-[13px] text-ink [overflow-wrap:anywhere]">{children}</div>;
}
