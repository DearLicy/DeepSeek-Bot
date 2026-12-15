import { useId } from "react";
import { cn } from "@/lib/cn";
import { validDelegation, type WorkDelegation, type WorkProgress, type WorkThread } from "@/state/work";
import { Switch } from "./SettingsPrimitives";

export type DelegationDraft = { count: string; concurrency?: string };
type Phase = WorkProgress["tasks"][number]["phase"];
const states: Record<Phase, string> = {
  waiting: "排队中", starting: "启动中", running: "执行中", completed: "已完成",
  cancelled: "已取消", failed: "失败", interrupted: "已中断",
};
const phaseOrder = Object.keys(states) as Phase[];
const field = "mt-1 w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2 tabular-nums text-ink focus:border-focus focus:outline-none aria-invalid:border-danger";
const number = (value: string) => /^\d{1,3}$/.test(value) ? Number(value) : NaN;
const defaultConcurrency = (count: number) => Math.min(8, count);

export function delegationDraft(value?: WorkDelegation): DelegationDraft | undefined {
  if (!value) return;
  return { count: String(value.count), concurrency: value.concurrency === defaultConcurrency(value.count) ? undefined : String(value.concurrency) };
}

export function parseDelegation(draft?: DelegationDraft): WorkDelegation | undefined {
  if (!draft) return;
  const count = number(draft.count);
  const concurrency = draft.concurrency === undefined ? defaultConcurrency(count) : number(draft.concurrency);
  if (validDelegation({ count, concurrency })) return { count, concurrency };
}

export function DelegationFields({ value, disabled, onChange }: {
  value?: DelegationDraft;
  disabled: boolean;
  onChange: (next: DelegationDraft | undefined) => void;
}) {
  const hint = useId();
  const count = value && number(value.count);
  const validCount = count !== undefined && count >= 4 && count <= 128;
  const wrongConcurrency = validCount && !parseDelegation(value);
  return (
    <section className="mt-3 border-t border-hairline/40 pt-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-medium">仅下一条任务分工</span>
        <Switch data-work-delegation="" checked={Boolean(value)} disabled={disabled}
          aria-label="仅下一条任务分工" aria-describedby={hint}
          onClick={() => onChange(value ? undefined : { count: "4" })} />
      </div>
      <p id={hint} className="mt-1 text-[12px] leading-relaxed text-ink-secondary">
        {value
          ? "临时子智能体会按可用容量分批执行。每个子智能体都会调用当前模型，可能增加费用。"
          : "让 4 至 128 个临时子智能体共同处理任务。"}
      </p>
      {value && <>
        <div className="mt-2 grid grid-cols-2 gap-3 text-[13px] text-ink-secondary">
          <label className="min-w-0">子智能体总数
            <input data-work-count="" type="number" min={4} max={128} step={1} inputMode="numeric"
              className={field} disabled={disabled} value={value.count} aria-invalid={!validCount}
              onChange={(event) => onChange({ ...value, count: event.target.value })} />
          </label>
          <label className="min-w-0">并发上限
            <input data-work-concurrency="" type="number" min={1} max={validCount ? count : 128} step={1} inputMode="numeric"
              className={field} disabled={disabled} aria-invalid={wrongConcurrency}
              value={value.concurrency ?? (validCount ? String(defaultConcurrency(count)) : "")}
              onChange={(event) => onChange({ ...value, concurrency: event.target.value })} />
          </label>
        </div>
        {(!validCount || wrongConcurrency) && <p className="mt-1 text-[12px] text-danger" role="alert">
          {!validCount ? "总数须为 4 至 128 的整数。" : `并发上限须为 1 至 ${count} 的整数。`}
        </p>}
      </>}
    </section>
  );
}

function counts(progress: WorkProgress) {
  const totals = { waiting: 0, starting: 0, running: 0, completed: 0, cancelled: 0, failed: 0, interrupted: 0 };
  for (const task of progress.tasks) totals[task.phase]++;
  return totals;
}

export function delegationBadge(thread?: WorkThread) {
  if (thread?.mode !== "work" || thread.engine !== "dsh" || !thread.confirmed) return;
  const run = thread.current?.delegation;
  if (run?.phase === "running") {
    const n = counts(run);
    return { phase: run.phase, text: `${n.completed}/${run.tasks.length}`, title: `分工中，已完成 ${n.completed} 项，共 ${run.tasks.length} 项` };
  }
  const next = thread.delegation;
  if (next) return { phase: "pending", text: `分工 ×${next.count}`, title: `下一条任务由 ${next.count} 个子智能体分工，并发上限 ${next.concurrency}` };
}

export function DelegationProgress({ progress }: { progress: WorkProgress }) {
  const totals = counts(progress);
  const total = progress.tasks.length;
  const settled = total - totals.waiting - totals.starting - totals.running;
  const firstIndex = progress.tasks.some((task) => task.index === 0) ? 1 : 0;
  return (
    <section data-work-delegation-progress={progress.phase} className="mt-3 rounded-xl bg-inset px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-2 text-[13px] font-medium">
        <span>子智能体分工 · {states[progress.phase]}</span>
        <span className="tabular-nums">并发上限 {progress.concurrency}</span>
      </div>
      <div role="progressbar" aria-label="已结束的子任务" aria-valuemin={0} aria-valuemax={total} aria-valuenow={settled}
        className="my-2 flex h-1.5 overflow-hidden rounded-full bg-control">
        {total > 0 && <div className="h-full bg-accent" style={{ width: `${100 * totals.completed / total}%` }} />}
        {settled > totals.completed && <div className="h-full bg-warning" style={{ width: `${100 * (settled - totals.completed) / total}%` }} />}
      </div>
      <p role="status" className="text-[12px] leading-relaxed tabular-nums text-ink-secondary">
        {phaseOrder.filter((phase) => totals[phase]).map((phase) => `${states[phase]} ${totals[phase]}`).join(" · ")}
      </p>
      {progress.phase === "running" && <p className="mt-1 text-[12px] text-ink-secondary">可在输入框中停止本次任务。</p>}
      {total > 0 && <details className="mt-1.5 text-[12px]">
        <summary className="cursor-pointer text-accent-text">查看 {total} 项分工</summary>
        <ol className="mt-2 grid max-h-36 grid-cols-2 gap-1 overflow-y-auto overscroll-contain tabular-nums">
          {progress.tasks.map(({ index, phase }) => <li key={index} className={cn("truncate", phase === "failed" && "text-danger")}>
            任务 {index + firstIndex} · {states[phase]}
          </li>)}
        </ol>
      </details>}
    </section>
  );
}
