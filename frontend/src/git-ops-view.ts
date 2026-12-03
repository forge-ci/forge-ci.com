import { duration } from "./format";
import { formatClock, formatRelativeAge, fromUnixSeconds } from "./time";

export const FRESH_HEARTBEAT_S = 30;
export const MAX_HEARTBEAT_AGE_S = 120;
export const OVER_TYPICAL_MULTIPLIER = 2;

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
  | { readonly kind: "waiting"; readonly oldestWaitS: number; readonly text: string }
  | { readonly kind: "stale"; readonly count: number; readonly text: string }
  | { readonly kind: "nominal"; readonly text: "on pace" };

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

export interface SlotsSummaryView {
  readonly display: string;
  readonly caption: string;
  readonly totalBusy: number | null;
  readonly servingBusy: number;
  readonly drainingBusy: number;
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

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function formatHoldReason(reason: string): string {
  if (reason.toLowerCase() === "drain") return "draining";
  return reason.replaceAll("_", " ");
}

export function buildHostLaneViews(
  host: string,
  lanes: readonly HostLaneInput[],
): readonly HostLaneView[] {
  return [...lanes]
    .sort((a, b) => a.lane.localeCompare(b.lane))
    .map((entry) => {
      const starting = entry.starting ?? 0;
      const stale = entry.age_s > FRESH_HEARTBEAT_S;
      const nearCapacity = entry.max > 0 && entry.busy / entry.max >= 0.9;
      const slotsLabel = `${String(entry.busy)}/${String(entry.max)} slots`;
      const parts = [
        `Org lane ${entry.lane} on ${host}: ${String(entry.busy)} busy of ${String(entry.max)} lane cap`,
      ];
      if (starting > 0) parts.push(`${String(starting)} starting`);
      if (entry.queued > 0) parts.push(`${String(entry.queued)} queued in this lane`);
      if (entry.hold !== null && entry.hold !== undefined) parts.push(`hold: ${entry.hold.reason}`);
      parts.push(`heartbeat ${duration(entry.age_s)}${stale ? " (stale)" : ""}`);
      const tooltip = `${parts.join(" · ")}. Lane caps are per-org concurrency limits on a shared host.`;
      const ariaParts = [`${entry.lane} lane: ${slotsLabel}`];
      if (starting > 0) ariaParts.push(`${String(starting)} starting`);
      if (entry.queued > 0) ariaParts.push(`${String(entry.queued)} queued`);
      return {
        lane: entry.lane,
        busy: entry.busy,
        starting,
        max: entry.max,
        queued: entry.queued,
        stale,
        nearCapacity,
        slotsLabel,
        ariaLabel: ariaParts.join(", "),
        tooltip,
      };
    });
}

export function buildSlotsSummaryView(hosts: readonly HostLaneInput[] | null): SlotsSummaryView {
  const active = hosts?.filter((entry) => entry.age_s <= MAX_HEARTBEAT_AGE_S) ?? [];
  if (active.length === 0) {
    return {
      display: "—",
      caption: "Capacity unavailable",
      totalBusy: null,
      servingBusy: 0,
      drainingBusy: 0,
      stale: false,
    };
  }
  const stale = active.some((entry) => entry.age_s > FRESH_HEARTBEAT_S);
  const servingBusy = active
    .filter((entry) => entry.hold === null || entry.hold === undefined)
    .reduce((sum, entry) => sum + entry.busy, 0);
  const drainingBusy = active
    .filter((entry) => entry.hold !== null && entry.hold !== undefined)
    .reduce((sum, entry) => sum + entry.busy, 0);
  const totalBusy = servingBusy + drainingBusy;
  const hostCount = new Set(active.map((entry) => entry.host)).size;
  const laneCount = active.length;
  let caption: string;
  if (drainingBusy > 0) {
    caption = `${String(servingBusy)} serving · ${String(drainingBusy)} draining${stale ? " · stale" : ""}`;
  } else {
    const scope = `${String(laneCount)} ${laneCount === 1 ? "lane" : "lanes"} · ${String(hostCount)} ${hostCount === 1 ? "host" : "hosts"}`;
    caption = stale ? `Last reported · ${scope}` : scope;
  }
  return {
    display: String(totalBusy),
    caption,
    totalBusy,
    servingBusy,
    drainingBusy,
    stale,
  };
}

export function buildHostGroupSummaryView(
  host: string,
  runningCount: number,
  allHosts: readonly HostLaneInput[],
): HostGroupSummaryView {
  const isDell = host.startsWith("dell-");
  const activeLanes = allHosts
    .filter((entry) => entry.host === host && entry.age_s <= MAX_HEARTBEAT_AGE_S)
    .sort((a, b) => a.lane.localeCompare(b.lane));

  if (activeLanes.length === 0) {
    return {
      host,
      isDell,
      runningCount,
      heartbeatAgeS: null,
      heartbeatState: "unavailable",
      holdReason: null,
      lanes: [],
    };
  }

  const anyStale = activeLanes.some((entry) => entry.age_s > FRESH_HEARTBEAT_S);
  const heartbeatAgeS = activeLanes.reduce(
    (acc, entry) => (anyStale ? Math.max(acc, entry.age_s) : Math.min(acc, entry.age_s)),
    anyStale ? 0 : Number.POSITIVE_INFINITY,
  );
  const holdEntry = activeLanes.find((entry) => entry.hold !== null && entry.hold !== undefined);
  const holdReason =
    holdEntry?.hold !== null && holdEntry?.hold !== undefined
      ? formatHoldReason(holdEntry.hold.reason)
      : null;

  const lanes = buildHostLaneViews(host, activeLanes);

  return {
    host,
    isDell,
    runningCount,
    heartbeatAgeS,
    heartbeatState: anyStale ? "stale" : "fresh",
    holdReason,
    lanes,
  };
}

const ETA_BASIS_LABELS: Record<EtaBasis, string> = {
  step_profile: "step profile",
  job_survival: "job history",
  queue_plus_job: "queue + job history",
};

export function buildRuntimeEtaView(eta: JobEtaInput | null | undefined): RuntimeEtaView | null {
  if (eta === null || eta === undefined || eta.confidence === "unavailable") return null;
  const overdueS = eta.overdue_s ?? null;
  const samples = eta.samples ?? 0;
  const sampleText = samples > 0 ? ` · ${String(samples)} runs` : "";
  const basisText = `${ETA_BASIS_LABELS[eta.basis]} (${eta.confidence} confidence${sampleText})`;

  if (overdueS !== null && overdueS > 0 && eta.remaining_p50_s === null) {
    const text = `past p95 (+${duration(overdueS)})`;
    return {
      text,
      tooltip: `Running ${duration(overdueS)} past historical p95 · ${basisText}`,
      tone: "overdue",
    };
  }

  if (eta.remaining_p50_s === null) return null;

  if (eta.basis === "queue_plus_job") {
    const waitS = eta.queue_wait_p50_s ?? 0;
    const runS = Math.max(0, eta.remaining_p50_s - waitS);
    const text =
      waitS >= 30 ? `~${duration(waitS)} wait + ~${duration(runS)} run` : `~${duration(runS)} run`;
    const finishText =
      eta.finish_at_p50 !== null
        ? `Est. finish ${formatClock(fromUnixSeconds(eta.finish_at_p50))} · `
        : "";
    return {
      text,
      tooltip: `${finishText}${text} · ${basisText}`,
      tone: "normal",
    };
  }

  const p50 = Math.max(1, eta.remaining_p50_s);
  const p95 = eta.remaining_p95_s;
  const wideRange = p95 !== null && p95 > p50 * 1.8 && p95 - p50 >= 120;
  const text = wideRange ? `~${duration(p50)}–${duration(p95)} left` : `~${duration(p50)} left`;
  const finishText =
    eta.finish_at_p50 !== null
      ? `Est. finish ${formatClock(fromUnixSeconds(eta.finish_at_p50))}`
      : `Est. ${text}`;
  const rangeText = p95 !== null && p95 > p50 ? ` (p95 ${duration(p95)} left)` : "";
  const stepText =
    (eta.total_remaining_steps ?? 0) > 0
      ? ` · ${String(eta.matched_steps ?? 0)}/${String(eta.total_remaining_steps ?? 0)} remaining steps matched`
      : "";
  return {
    text,
    tooltip: `${finishText}${rangeText}${stepText} · ${basisText}`,
    tone: "normal",
  };
}

export function buildRuntimeMetricView(input: RuntimeMetricInput): RuntimeMetricView {
  const { elapsedS, p50S, p95S, samples, eta } = input;
  const etaView = buildRuntimeEtaView(eta);
  const primaryText = elapsedS === null ? "—" : duration(elapsedS);

  if (elapsedS === null || p50S === null || p50S <= 0) {
    const label =
      elapsedS === null
        ? "Runtime unavailable"
        : `Runtime ${primaryText} (no completed baseline yet)`;
    return {
      elapsedS,
      p50S,
      p95S,
      samples,
      band: "no_baseline",
      scaleMaxS: null,
      fillPct: null,
      p50Pct: null,
      p95Pct: null,
      primaryText,
      baselineText: elapsedS === null ? null : "no baseline",
      statusTag: null,
      eta: etaView,
      ariaLabel: label,
      tooltip: etaView !== null ? `${label} · ${etaView.tooltip}` : label,
    };
  }

  const hasDistinctP95 = p95S !== null && p95S > p50S && (samples === 0 || samples >= 2);
  const scaleMaxS = hasDistinctP95
    ? Math.max(elapsedS, p95S * 1.25, p50S * 2.2, 1)
    : Math.max(elapsedS, p50S * 2.5, 1);

  const fillPct = clampPct((elapsedS / scaleMaxS) * 100);
  const p50Pct = clampPct((p50S / scaleMaxS) * 100);
  const p95Pct = hasDistinctP95 ? clampPct((p95S / scaleMaxS) * 100) : null;

  let band: RuntimeBand;
  let statusTag: string | null = null;
  let bandDescription: string;
  if (hasDistinctP95 && elapsedS > p95S) {
    if (elapsedS > p50S * OVER_TYPICAL_MULTIPLIER) {
      band = "over_typical";
      statusTag = ">2× p50";
      bandDescription = "over 2× p50 and p95";
    } else {
      band = "over_p95";
      statusTag = ">p95";
      bandDescription = "over p95";
    }
  } else if (!hasDistinctP95 && elapsedS > p50S * OVER_TYPICAL_MULTIPLIER) {
    band = "over_typical";
    statusTag = ">2× p50";
    bandDescription = "over 2× p50";
  } else if (elapsedS > p50S) {
    band = "elevated";
    bandDescription = "above p50";
  } else {
    band = "normal";
    bandDescription = "within p50";
  }

  const baselineText = hasDistinctP95
    ? `p50 ${duration(p50S)} · p95 ${duration(p95S)}`
    : `p50 ${duration(p50S)}`;

  const sampleSuffix =
    samples > 0 ? ` (${String(samples)} recent ${samples === 1 ? "run" : "runs"})` : "";
  const baseTooltip = `Runtime ${primaryText} (${bandDescription}) · ${baselineText}${sampleSuffix}`;
  const tooltip = etaView !== null ? `${baseTooltip} · ${etaView.tooltip}` : baseTooltip;

  return {
    elapsedS,
    p50S,
    p95S: hasDistinctP95 ? p95S : null,
    samples,
    band,
    scaleMaxS,
    fillPct,
    p50Pct,
    p95Pct,
    primaryText,
    baselineText,
    statusTag,
    eta: etaView,
    ariaLabel: tooltip,
    tooltip,
  };
}

const DELL_RUNNER_RE = /^(dell-[a-z0-9]+)(?:-dyn-(.+))?/i;

export function parseJobLocation(job: Pick<JobViewInput, "runner_name" | "runner" | "host">): {
  readonly host: string;
  readonly slot: string;
} {
  const match = DELL_RUNNER_RE.exec(job.runner_name ?? job.runner ?? "");
  return {
    host: match?.[1]?.toLowerCase() ?? job.host,
    slot: match?.[2]?.replace(/-jit-[0-9a-f]{16}$/i, "") ?? "—",
  };
}

function shortHostName(host: string): string {
  return host.startsWith("dell-") ? host.slice(5) : host;
}

export function buildStepProgressView(job: JobViewInput): StepProgressView {
  if (job.state === "queued") {
    const waited = job.waited_s;
    return {
      kind: "queued",
      waitedS: waited,
      fillPct: waited === null ? 0 : clampPct((waited / 300) * 100),
      warn: waited !== null && waited >= 120,
      label: "Waiting for runner",
    };
  }
  const total = job.steps.length;
  const completed = job.steps.filter((step) => step[1] === "completed").length;
  if (job.state === "finished") {
    const failed = job.steps.find((step) => step[2] === "failure" || step[2] === "timed_out");
    const failedStep = failed?.[0] ?? null;
    const summaryText =
      failedStep !== null
        ? `Failed at ${failedStep}`
        : total > 0
          ? `${String(completed)}/${String(total)} steps`
          : "Completed";
    return { kind: "finished", completed, total, failedStep, summaryText };
  }
  const activeIdx = job.steps.findIndex((step) => step[1] === "in_progress");
  const active = activeIdx >= 0 ? job.steps[activeIdx] : undefined;
  const fillPct =
    total === 0 ? 0 : clampPct(((completed + (active !== undefined ? 0.5 : 0)) / total) * 100);
  const stepText =
    active !== undefined
      ? active[0]
      : total === 0
        ? "Starting…"
        : completed >= total
          ? "Finishing…"
          : "Preparing…";
  return {
    kind: "running",
    completed,
    activeIndex: activeIdx >= 0 ? activeIdx + 1 : null,
    total,
    fillPct,
    counterText:
      total > 0 ? `${String(activeIdx >= 0 ? activeIdx + 1 : completed)}/${String(total)}` : null,
    stepText,
  };
}

function resolveRowTone(job: JobViewInput, runtime: RuntimeMetricView): JobRowTone {
  if (job.state === "queued") return "queued";
  if (job.state === "finished") {
    if (job.conclusion === "success") return "finished_success";
    if (job.conclusion === "failure" || job.conclusion === "timed_out") return "finished_failure";
    return "finished_neutral";
  }
  switch (runtime.band) {
    case "over_typical":
      return "running_over_typical";
    case "over_p95":
      return "running_over_p95";
    case "elevated":
      return "running_elevated";
    case "normal":
    case "no_baseline":
      return "running_normal";
  }
}

export function buildEnhancedJobRowView(
  job: JobViewInput,
  options: { readonly groupMode: GroupingMode; readonly nowS: number },
): EnhancedJobRowView {
  const [orgPart, repoPart] = job.repo.split("/");
  const org = orgPart ?? job.repo;
  const repoShort = repoPart ?? job.repo;
  const loc = parseJobLocation(job);
  const runtime = buildRuntimeMetricView({
    elapsedS: job.state === "queued" ? job.waited_s : job.runtime_s,
    p50S: job.typical_s,
    p95S: job.p95_s ?? null,
    samples: job.baseline_samples ?? 0,
    eta: job.eta ?? null,
  });
  const tone = resolveRowTone(job, runtime);

  let placement: RunnerPlacementView;
  if (job.state === "queued") {
    const visibleLabels = job.labels.slice(0, 2);
    placement = {
      kind: "queued",
      visibleLabels,
      overflowCount: Math.max(0, job.labels.length - visibleLabels.length),
      allLabelsTooltip: job.labels.join(", "),
    };
  } else if (loc.host.startsWith("dell-")) {
    placement = {
      kind: "dell",
      host: loc.host,
      shortHost: shortHostName(loc.host),
      slot: loc.slot,
      showHost: options.groupMode === "org",
    };
  } else {
    placement = {
      kind: "hosted",
      label: job.placement || loc.host || "Runner",
    };
  }

  const refKind: EnhancedJobRowView["refKind"] =
    job.pr_number !== null
      ? "pr"
      : job.ref === "merge_group"
        ? "merge_group"
        : job.ref === "main"
          ? "main"
          : "branch";
  const refLabel =
    job.pr_number !== null
      ? `PR #${String(job.pr_number)}`
      : job.ref === "merge_group"
        ? "merge group"
        : (job.branch ?? "—");

  const runUrl = `https://github.com/${job.repo}/actions/runs/${String(job.run_id)}`;
  const defaultLogs = `${runUrl}/job/${String(job.id)}`;
  const logsUrl = job.html_url?.startsWith(`${defaultLogs}#`) === true ? job.html_url : defaultLogs;

  const notableWait =
    job.state === "running" && job.waited_s !== null && job.waited_s >= 30
      ? { text: `waited ${duration(job.waited_s)}`, warn: job.waited_s >= 120 }
      : null;

  const completedAgeText =
    job.state === "finished" && job.completed_at !== null
      ? formatRelativeAge(Math.max(0, options.nowS - job.completed_at))
      : null;

  return {
    key: `${job.repo}#${String(job.id)}`,
    state: job.state,
    tone,
    org,
    repoFull: job.repo,
    repoDisplay: options.groupMode === "org" ? repoShort : job.repo,
    workflowPrefix:
      job.workflow !== null && job.workflow !== "" && job.workflow !== job.name
        ? job.workflow
        : null,
    jobName: job.name,
    stale: job.stale,
    prNumber: job.pr_number,
    refLabel,
    refKind,
    shortSha: job.head_sha !== null ? job.head_sha.slice(0, 7) : null,
    fullSha: job.head_sha,
    actor: job.actor,
    placement,
    notableWait,
    stepProgress: buildStepProgressView(job),
    runtime,
    conclusion: job.conclusion,
    completedAgeText,
    runUrl,
    logsUrl,
  };
}

function buildOrgLanes(
  org: string,
  hosts: readonly HostLaneInput[],
): readonly OrgLaneCapacityView[] {
  const orgLower = org.toLowerCase();
  return hosts
    .filter((entry) => entry.lane.toLowerCase() === orgLower && entry.age_s <= MAX_HEARTBEAT_AGE_S)
    .sort((a, b) => a.host.localeCompare(b.host))
    .map((entry) => {
      const starting = entry.starting ?? 0;
      const stale = entry.age_s > FRESH_HEARTBEAT_S;
      const nearCapacity = entry.max > 0 && entry.busy / entry.max >= 0.9;
      const holdReason =
        entry.hold !== null && entry.hold !== undefined
          ? formatHoldReason(entry.hold.reason)
          : null;
      const ratioText = `${String(entry.busy)}/${String(entry.max)}`;
      const parts = [`${entry.host} (${entry.lane} lane): ${ratioText} busy`];
      if (starting > 0) parts.push(`${String(starting)} starting`);
      if (entry.queued > 0) parts.push(`${String(entry.queued)} queued`);
      if (holdReason !== null) parts.push(holdReason);
      parts.push(`heartbeat ${duration(entry.age_s)}${stale ? " (stale)" : ""}`);
      return {
        host: entry.host,
        shortHost: shortHostName(entry.host),
        lane: entry.lane,
        busy: entry.busy,
        max: entry.max,
        starting,
        queued: entry.queued,
        stale,
        nearCapacity,
        holdReason,
        ratioText,
        ariaLabel: `${entry.host} ${entry.lane} lane: ${ratioText} slots`,
        tooltip: `${parts.join(" · ")}. Lane caps are per-org concurrency limits on a shared host.`,
      };
    });
}

export function buildOrgGroupViews(
  jobs: readonly JobViewInput[],
  hosts: readonly HostLaneInput[],
  nowS: number,
): readonly OrgGroupView[] {
  const byOrg = new Map<string, { org: string; jobs: JobViewInput[] }>();
  for (const job of jobs) {
    const orgName = job.repo.split("/")[0] ?? job.repo;
    const key = orgName.toLowerCase();
    const bucket = byOrg.get(key) ?? { org: orgName, jobs: [] };
    bucket.jobs.push(job);
    byOrg.set(key, bucket);
  }

  const groups: OrgGroupView[] = [];
  for (const { org, jobs: orgJobs } of byOrg.values()) {
    const sortedJobs = [...orgJobs].sort((a, b) => {
      const rank = (state: JobViewInput["state"]): number =>
        state === "queued" ? 0 : state === "running" ? 1 : 2;
      const diff = rank(a.state) - rank(b.state);
      if (diff !== 0) return diff;
      if (a.state === "queued") return (b.waited_s ?? 0) - (a.waited_s ?? 0);
      if (a.state === "running") return (b.runtime_s ?? 0) - (a.runtime_s ?? 0);
      return (b.completed_at ?? 0) - (a.completed_at ?? 0);
    });
    const rows = sortedJobs.map((job) => buildEnhancedJobRowView(job, { groupMode: "org", nowS }));
    const runningJobs = sortedJobs.filter((j) => j.state === "running");
    const queuedJobs = sortedJobs.filter((j) => j.state === "queued");
    const finishedJobs = sortedJobs.filter((j) => j.state === "finished");
    const failedCount = finishedJobs.filter(
      (j) => j.conclusion === "failure" || j.conclusion === "timed_out",
    ).length;
    const slowRows = rows.filter(
      (r) => r.tone === "running_over_p95" || r.tone === "running_over_typical",
    );
    const severeSlow = slowRows.some((r) => r.tone === "running_over_typical");
    const staleCount = sortedJobs.filter((j) => j.stale).length;
    const oldestWaitS = queuedJobs.reduce<number | null>(
      (max, j) => (j.waited_s === null ? max : Math.max(max ?? 0, j.waited_s)),
      null,
    );
    const maxRuntimeS = runningJobs.reduce<number | null>(
      (max, j) => (j.runtime_s === null ? max : Math.max(max ?? 0, j.runtime_s)),
      null,
    );
    const latestCompleted = finishedJobs.reduce<number | null>(
      (max, j) => (j.completed_at === null ? max : Math.max(max ?? 0, j.completed_at)),
      null,
    );

    let metricText: string | null = null;
    if (maxRuntimeS !== null) metricText = `max ${duration(maxRuntimeS)}`;
    else if (oldestWaitS !== null) metricText = `wait ${duration(oldestWaitS)}`;
    else if (latestCompleted !== null)
      metricText = `latest ${formatRelativeAge(Math.max(0, nowS - latestCompleted))}`;

    // Roll-up ETA across active jobs in this org.
    const maxEtaS = runningJobs.reduce<number | null>((max, j) => {
      const rem = j.eta?.remaining_p50_s ?? null;
      return rem === null ? max : Math.max(max ?? 0, rem);
    }, null);
    const anyOverdue = runningJobs.some(
      (j) => (j.eta?.overdue_s ?? 0) > 0 && j.eta?.remaining_p50_s === null,
    );
    const etaSummaryText =
      maxEtaS !== null ? `~${duration(maxEtaS)} left` : anyOverdue ? "past p95" : null;

    let health: OrgHealthSignal | null = null;
    if (slowRows.length > 0) {
      health = {
        kind: "slow",
        count: slowRows.length,
        severe: severeSlow,
        text: `▲ ${String(slowRows.length)} slow`,
      };
    } else if (oldestWaitS !== null && oldestWaitS >= 60) {
      health = { kind: "waiting", oldestWaitS, text: `wait ${duration(oldestWaitS)}` };
    } else if (staleCount > 0) {
      health = { kind: "stale", count: staleCount, text: "stale" };
    } else if (runningJobs.length > 0) {
      health = { kind: "nominal", text: "on pace" };
    }

    const lanes = buildOrgLanes(org, hosts);
    let laneFallback: OrgGroupView["laneFallback"] = null;
    if (lanes.length === 0 && (runningJobs.length > 0 || queuedJobs.length > 0)) {
      const allHosted =
        runningJobs.length > 0 && runningJobs.every((j) => j.placement === "GitHub hosted");
      laneFallback = allHosted ? "hosted" : "unavailable";
    }

    groups.push({
      org,
      key: `org:${org.toLowerCase()}`,
      runningCount: runningJobs.length,
      queuedCount: queuedJobs.length,
      finishedCount: finishedJobs.length,
      failedCount,
      slowCount: slowRows.length,
      staleCount,
      oldestWaitS,
      maxRuntimeS,
      metricText,
      etaSummaryText,
      health,
      lanes,
      laneFallback,
      rows,
    });
  }

  return groups.sort(
    (a, b) =>
      b.runningCount + b.queuedCount - (a.runningCount + a.queuedCount) ||
      b.queuedCount - a.queuedCount ||
      b.slowCount - a.slowCount ||
      a.org.toLowerCase().localeCompare(b.org.toLowerCase()),
  );
}
