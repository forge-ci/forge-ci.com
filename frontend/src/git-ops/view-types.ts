export const HEARTBEAT = Object.freeze({
  freshS: 30,
  maxAgeS: 120,
} as const);
export const RUNTIME_ALERT = Object.freeze({
  overTypicalMultiplier: 2,
  minSamples: 3,
} as const);

export type GroupingMode = "org" | "host";

export type JobRowTone =
  | "queued"
  | "running_normal"
  | "running_elevated"
  | "running_over_p95"
  | "running_over_typical"
  | "finished_success"
  | "finished_failure"
  | "finished_neutral";

export type StepProgressView =
  | {
      readonly kind: "running";
      readonly completed: number;
      readonly activeIndex: number | null;
      readonly total: number;
      readonly fillPct: number;
      readonly counterText: string | null;
      readonly stepText: string;
    }
  | {
      readonly kind: "queued";
      readonly waitedS: number | null;
      readonly fillPct: number;
      readonly warn: boolean;
      readonly label: string;
    }
  | {
      readonly kind: "finished";
      readonly completed: number;
      readonly total: number;
      readonly failedStep: string | null;
      readonly summaryText: string;
    };

export type RunnerPlacementView =
  | {
      readonly kind: "dell";
      readonly host: string;
      readonly shortHost: string;
      readonly slot: string;
      readonly showHost: boolean;
    }
  | {
      readonly kind: "hosted";
      readonly label: string;
    }
  | {
      readonly kind: "queued";
      readonly visibleLabels: readonly string[];
      readonly overflowCount: number;
      readonly allLabelsTooltip: string;
    };

export type HeartbeatState = "fresh" | "stale" | "unavailable";
export type RuntimeBand = "no_baseline" | "normal" | "elevated" | "over_p95" | "over_typical";
export type EtaBasis = "step_profile" | "job_survival" | "queue_plus_job";
export type EtaConfidence = "high" | "medium" | "low" | "unavailable";

export interface JobEtaInput {
  readonly basis: EtaBasis;
  readonly confidence: EtaConfidence;
  readonly remaining_p50_s: number | null;
  readonly remaining_p95_s: number | null;
  readonly finish_at_p50: number | null;
  readonly finish_at_p95: number | null;
  readonly overdue_s?: number | null | undefined;
  readonly queue_wait_p50_s?: number | null | undefined;
  readonly matched_steps?: number | undefined;
  readonly total_remaining_steps?: number | undefined;
  readonly samples?: number | undefined;
}

export interface RuntimeEtaView {
  readonly text: string;
  readonly tooltip: string;
  readonly tone: "normal" | "overdue";
}

export interface HostHold {
  readonly reason: string;
  readonly age_s: number;
}

export interface HostLaneInput {
  readonly host: string;
  readonly lane: string;
  readonly age_s: number;
  readonly busy: number;
  readonly max: number;
  readonly queued: number;
  readonly starting?: number | undefined;
  readonly hold?: HostHold | null | undefined;
}

export interface HostLaneView {
  readonly lane: string;
  readonly busy: number;
  readonly starting: number;
  readonly max: number;
  readonly queued: number;
  readonly stale: boolean;
  readonly nearCapacity: boolean;
  readonly slotsLabel: string;
  readonly ariaLabel: string;
  readonly tooltip: string;
}

export interface HostGroupSummaryView {
  readonly host: string;
  readonly isDell: boolean;
  readonly runningCount: number;
  readonly heartbeatAgeS: number | null;
  readonly heartbeatState: HeartbeatState;
  readonly holdReason: string | null;
  readonly lanes: readonly HostLaneView[];
}

export interface QuickSlotsInput {
  readonly busy: number;
  readonly total: number;
  readonly stale?: boolean;
}

export interface SlotsClassRow {
  readonly label: string;
  readonly value: string;
}

export interface SlotsSummaryView {
  readonly display: string;
  readonly caption: string;
  readonly totalBusy: number | null;
  readonly totalCapacity: number | null;
  readonly servingBusy: number;
  readonly drainingBusy: number;
  readonly quickDisplay: string;
  readonly workerDisplay: string;
  readonly rows: readonly SlotsClassRow[];
  readonly stale: boolean;
}

export interface RuntimeMetricInput {
  readonly elapsedS: number | null;
  readonly p50S: number | null;
  readonly p95S: number | null;
  readonly samples: number;
  readonly eta?: JobEtaInput | null | undefined;
}

export interface RuntimeMetricView {
  readonly elapsedS: number | null;
  readonly p50S: number | null;
  readonly p95S: number | null;
  readonly samples: number;
  readonly band: RuntimeBand;
  readonly scaleMaxS: number | null;
  readonly fillPct: number | null;
  readonly p50Pct: number | null;
  readonly p95Pct: number | null;
  readonly primaryText: string;
  readonly baselineText: string | null;
  readonly statusTag: string | null;
  readonly eta: RuntimeEtaView | null;
  readonly ariaLabel: string;
  readonly tooltip: string;
}

export interface JobViewInput {
  readonly id: number;
  readonly run_id: number;
  readonly repo: string;
  readonly workflow: string | null;
  readonly name: string;
  readonly branch: string | null;
  readonly conclusion: string | null;
  readonly runner_name: string | null;
  readonly runner: string | null;
  readonly placement: string;
  readonly html_url: string | null;
  readonly head_sha: string | null;
  readonly actor: string | null;
  readonly pr_number: number | null;
  readonly labels: readonly string[];
  readonly ref: string;
  readonly state: "queued" | "running" | "finished";
  readonly host: string;
  readonly stale: boolean;
  readonly completed_at: number | null;
  readonly waited_s: number | null;
  readonly runtime_s: number | null;
  readonly typical_s: number | null;
  readonly p95_s?: number | null | undefined;
  readonly baseline_samples?: number | undefined;
  readonly eta?: JobEtaInput | null | undefined;
  readonly steps: readonly (readonly [string, string, string | null])[];
}

export interface EnhancedJobRowView {
  readonly key: string;
  readonly state: "queued" | "running" | "finished";
  readonly tone: JobRowTone;
  readonly org: string;
  readonly repoFull: string;
  readonly repoDisplay: string;
  readonly workflowPrefix: string | null;
  readonly jobName: string;
  readonly stale: boolean;
  readonly prNumber: number | null;
  readonly refLabel: string;
  readonly refKind: "pr" | "merge_group" | "main" | "branch";
  readonly shortSha: string | null;
  readonly fullSha: string | null;
  readonly actor: string | null;
  readonly placement: RunnerPlacementView;
  readonly notableWait: { readonly text: string; readonly warn: boolean } | null;
  readonly stepProgress: StepProgressView;
  readonly runtime: RuntimeMetricView;
  readonly conclusion: string | null;
  readonly completedAgeText: string | null;
  readonly runUrl: string;
  readonly logsUrl: string;
}

export interface OrgLaneCapacityView {
  readonly host: string;
  readonly shortHost: string;
  readonly lane: string;
  readonly busy: number;
  readonly max: number;
  readonly starting: number;
  readonly queued: number;
  readonly stale: boolean;
  readonly nearCapacity: boolean;
  readonly holdReason: string | null;
  readonly ratioText: string;
  readonly ariaLabel: string;
  readonly tooltip: string;
}

export type OrgHealthSignal =
  | {
      readonly kind: "slow";
      readonly count: number;
      readonly severe: boolean;
      readonly text: string;
    }
  | {
      readonly kind: "waiting";
      readonly oldestWaitS: number;
      readonly severe: boolean;
      readonly text: string;
      readonly tooltip: string;
    }
  | { readonly kind: "stale"; readonly count: number; readonly text: string }
  | { readonly kind: "nominal"; readonly text: "on pace" };

export interface HostOrgSubgroupView {
  readonly org: string;
  readonly host: string;
  readonly laneLabel: string | null;
  readonly laneTooltip: string | null;
  readonly rows: readonly EnhancedJobRowView[];
}

export interface OrgGroupView {
  readonly org: string;
  readonly key: string;
  readonly runningCount: number;
  readonly queuedCount: number;
  readonly finishedCount: number;
  readonly failedCount: number;
  readonly slowCount: number;
  readonly staleCount: number;
  readonly oldestWaitS: number | null;
  readonly maxRuntimeS: number | null;
  readonly metricText: string | null;
  readonly etaSummaryText: string | null;
  readonly health: OrgHealthSignal | null;
  readonly lanes: readonly OrgLaneCapacityView[];
  readonly laneFallback: "hosted" | "unavailable" | null;
  readonly rows: readonly EnhancedJobRowView[];
}

export function clampPct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

export function formatHoldReason(reason: string): string {
  if (reason.toLowerCase() === "drain") return "draining";
  return reason.replaceAll("_", " ");
}
