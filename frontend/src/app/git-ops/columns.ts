import type { JobRowTone } from "../../git-ops-view";
import styles from "../../git-ops.module.css";

/** The five columns of every job table, in order. */
export const JOB_COLUMNS = [
  { key: "job", label: "Job", className: styles.opsColJob },
  { key: "runner", label: "Runner", className: styles.opsColRunner },
  { key: "step", label: "Progress", className: styles.opsColStep },
  { key: "runtime", label: "Runtime", className: styles.opsColRuntime },
  { key: "links", label: "Actions", className: styles.opsColLinks },
] as const;

export const ROW_TONE_CLASS: Record<JobRowTone, string> = {
  queued: styles.opsRowQueued,
  running_normal: styles.opsRowRunningNormal,
  running_elevated: styles.opsRowRunningElevated,
  running_over_typical: styles.opsRowRunningOverTypical,
  running_over_p95: styles.opsRowRunningOverP95,
  finished_success: styles.opsRowFinishedSuccess,
  finished_failure: styles.opsRowFinishedFailure,
  finished_neutral: styles.opsRowFinishedNeutral,
};
