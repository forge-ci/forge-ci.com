import type { JobRowTone } from "../../git-ops-view";

/** The five columns of every job table, in order. */
export const JOB_COLUMNS = [
  { key: "job", label: "Job", width: "w-auto", card: "cards:col-span-full" },
  { key: "runner", label: "Runner", width: "w-[15%]", card: "cards:col-[1/2]" },
  { key: "step", label: "Progress", width: "w-[18%]", card: "cards:col-span-full" },
  { key: "runtime", label: "Runtime", width: "w-[25%]", card: "cards:col-span-full" },
  {
    key: "links",
    label: "Actions",
    width: "w-[148px] whitespace-nowrap",
    card: "cards:col-[2/3] cards:[place-self:center_end]",
  },
] as const;

export const ROW_TONE_CLASS: Record<JobRowTone, string> = {
  queued: "[--row-accent:var(--warning)]",
  running_normal: "[--row-accent:var(--series-2)]",
  running_elevated: "[--row-accent:var(--series-1)]",
  running_over_typical: "[--row-accent:var(--series-3)]",
  running_over_p95: "[--row-accent:var(--warning)]",
  finished_success: "[--row-accent:var(--series-2)]",
  finished_failure: "[--row-accent:var(--series-3)]",
  finished_neutral: "[--row-accent:var(--text-muted)]",
};
