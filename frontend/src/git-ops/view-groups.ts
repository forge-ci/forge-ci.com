import { duration } from "../format";
import { formatRelativeAge } from "../time";
import { buildRuntimeMetricView } from "./view-runtime";
import {
  clampPct,
  formatHoldReason,
  FRESH_HEARTBEAT_S,
  MAX_HEARTBEAT_AGE_S,
  type EnhancedJobRowView,
  type GroupingMode,
  type HostLaneInput,
  type JobRowTone,
  type JobViewInput,
  type OrgGroupView,
  type OrgHealthSignal,
  type OrgLaneCapacityView,
  type RunnerPlacementView,
  type RuntimeMetricView,
  type StepProgressView,
} from "./view-types";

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

function buildRunningStepProgress(job: JobViewInput, completed: number): StepProgressView {
  const total = job.steps.length;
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
  return buildRunningStepProgress(job, completed);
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

function buildPlacementView(
  job: JobViewInput,
  loc: { readonly host: string; readonly slot: string },
  groupMode: GroupingMode,
): RunnerPlacementView {
  if (job.state === "queued") {
    const visibleLabels = job.labels.slice(0, 2);
    return {
      kind: "queued",
      visibleLabels,
      overflowCount: Math.max(0, job.labels.length - visibleLabels.length),
      allLabelsTooltip: job.labels.join(", "),
    };
  }
  if (loc.host.startsWith("dell-")) {
    return {
      kind: "dell",
      host: loc.host,
      shortHost: shortHostName(loc.host),
      slot: loc.slot,
      showHost: groupMode === "org",
    };
  }
  return { kind: "hosted", label: job.placement || loc.host || "Runner" };
}

function buildRefDisplay(job: JobViewInput): {
  readonly refKind: EnhancedJobRowView["refKind"];
  readonly refLabel: string;
} {
  if (job.pr_number !== null) {
    return { refKind: "pr", refLabel: `PR #${String(job.pr_number)}` };
  }
  if (job.ref === "merge_group") {
    return { refKind: "merge_group", refLabel: "merge group" };
  }
  return {
    refKind: job.ref === "main" ? "main" : "branch",
    refLabel: job.branch ?? "—",
  };
}

function buildRowMeta(
  job: JobViewInput,
  nowS: number,
): {
  readonly workflowPrefix: string | null;
  readonly notableWait: { readonly text: string; readonly warn: boolean } | null;
  readonly completedAgeText: string | null;
  readonly runUrl: string;
  readonly logsUrl: string;
} {
  const runUrl = `https://github.com/${job.repo}/actions/runs/${String(job.run_id)}`;
  const defaultLogs = `${runUrl}/job/${String(job.id)}`;
  const logsUrl = job.html_url?.startsWith(`${defaultLogs}#`) === true ? job.html_url : defaultLogs;
  const workflowPrefix =
    job.workflow !== null && job.workflow !== "" && job.workflow !== job.name ? job.workflow : null;
  const notableWait =
    job.state === "running" && job.waited_s !== null && job.waited_s >= 30
      ? { text: `waited ${duration(job.waited_s)}`, warn: job.waited_s >= 120 }
      : null;
  const completedAgeText =
    job.state === "finished" && job.completed_at !== null
      ? formatRelativeAge(Math.max(0, nowS - job.completed_at))
      : null;
  return { workflowPrefix, notableWait, completedAgeText, runUrl, logsUrl };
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
  const { refKind, refLabel } = buildRefDisplay(job);
  const meta = buildRowMeta(job, options.nowS);

  return {
    key: `${job.repo}#${String(job.id)}`,
    state: job.state,
    tone: resolveRowTone(job, runtime),
    org,
    repoFull: job.repo,
    repoDisplay: options.groupMode === "org" ? repoShort : job.repo,
    workflowPrefix: meta.workflowPrefix,
    jobName: job.name,
    stale: job.stale,
    prNumber: job.pr_number,
    refLabel,
    refKind,
    shortSha: job.head_sha !== null ? job.head_sha.slice(0, 7) : null,
    fullSha: job.head_sha,
    actor: job.actor,
    placement: buildPlacementView(job, loc, options.groupMode),
    notableWait: meta.notableWait,
    stepProgress: buildStepProgressView(job),
    runtime,
    conclusion: job.conclusion,
    completedAgeText: meta.completedAgeText,
    runUrl: meta.runUrl,
    logsUrl: meta.logsUrl,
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
        nearCapacity: entry.max > 0 && entry.busy / entry.max >= 0.9,
        holdReason,
        ratioText,
        ariaLabel: `${entry.host} ${entry.lane} lane: ${ratioText} slots`,
        tooltip: `${parts.join(" · ")}. Lane caps are per-org concurrency limits on a shared host.`,
      };
    });
}

function sortOrgJobs(jobs: readonly JobViewInput[]): JobViewInput[] {
  const rank = (state: JobViewInput["state"]): number =>
    state === "queued" ? 0 : state === "running" ? 1 : 2;
  return [...jobs].sort((a, b) => {
    const diff = rank(a.state) - rank(b.state);
    if (diff !== 0) return diff;
    if (a.state === "queued") return (b.waited_s ?? 0) - (a.waited_s ?? 0);
    if (a.state === "running") return (b.runtime_s ?? 0) - (a.runtime_s ?? 0);
    return (b.completed_at ?? 0) - (a.completed_at ?? 0);
  });
}

function maxOrNull<T>(items: readonly T[], pick: (item: T) => number | null): number | null {
  return items.reduce<number | null>((acc, item) => {
    const value = pick(item);
    return value === null ? acc : Math.max(acc ?? 0, value);
  }, null);
}

const EXTREME_WAIT_S = 24 * 60 * 60;

function buildOrgHealth(
  slowRows: readonly EnhancedJobRowView[],
  oldestWaitS: number | null,
  staleCount: number,
  runningCount: number,
): OrgHealthSignal | null {
  if (slowRows.length > 0) {
    const severe = slowRows.some((r) => r.tone === "running_over_typical");
    return {
      kind: "slow",
      count: slowRows.length,
      severe,
      text: `▲ ${String(slowRows.length)} slow`,
    };
  }
  if (oldestWaitS !== null && oldestWaitS >= 60) {
    const severe = oldestWaitS >= EXTREME_WAIT_S;
    const waitLabel = duration(oldestWaitS);
    return {
      kind: "waiting",
      oldestWaitS,
      severe,
      text: severe ? `stale wait ${waitLabel}` : `oldest wait ${waitLabel}`,
      tooltip: severe
        ? `Oldest queued job has waited ${waitLabel} (>24h) — may be awaiting manual approval or stale GitHub state`
        : `Longest currently queued job in this org has waited ${waitLabel}`,
    };
  }
  if (staleCount > 0) return { kind: "stale", count: staleCount, text: "stale" };
  if (runningCount > 0) return { kind: "nominal", text: "on pace" };
  return null;
}

function buildSingleOrgGroup(
  org: string,
  orgJobs: readonly JobViewInput[],
  hosts: readonly HostLaneInput[],
  nowS: number,
): OrgGroupView {
  const sortedJobs = sortOrgJobs(orgJobs);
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
  const staleCount = sortedJobs.filter((j) => j.stale).length;
  const oldestWaitS = maxOrNull(queuedJobs, (j) => j.waited_s);
  const maxRuntimeS = maxOrNull(runningJobs, (j) => j.runtime_s);
  const latestCompleted = maxOrNull(finishedJobs, (j) => j.completed_at);
  const health = buildOrgHealth(slowRows, oldestWaitS, staleCount, runningJobs.length);
  const metricText =
    maxRuntimeS !== null
      ? `max ${duration(maxRuntimeS)}`
      : oldestWaitS !== null && health?.kind !== "waiting"
        ? `oldest wait ${duration(oldestWaitS)}`
        : latestCompleted !== null
          ? `latest ${formatRelativeAge(Math.max(0, nowS - latestCompleted))}`
          : null;
  const maxEtaS = maxOrNull(runningJobs, (j) => j.eta?.remaining_p50_s ?? null);
  const anyOverdue = runningJobs.some(
    (j) => (j.eta?.overdue_s ?? 0) > 0 && j.eta?.remaining_p50_s === null,
  );
  const etaSummaryText = anyOverdue
    ? "past p95"
    : maxEtaS !== null
      ? `~${duration(maxEtaS)} left`
      : null;
  const lanes = buildOrgLanes(org, hosts);
  let laneFallback: OrgGroupView["laneFallback"] = null;
  if (lanes.length === 0 && (runningJobs.length > 0 || queuedJobs.length > 0)) {
    const allHosted =
      runningJobs.length > 0 && runningJobs.every((j) => j.placement === "GitHub hosted");
    laneFallback = allHosted ? "hosted" : "unavailable";
  }

  return {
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
  };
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
  const groups = [...byOrg.values()].map(({ org, jobs: orgJobs }) =>
    buildSingleOrgGroup(org, orgJobs, hosts, nowS),
  );
  return groups.sort(
    (a, b) =>
      b.runningCount + b.queuedCount - (a.runningCount + a.queuedCount) ||
      b.queuedCount - a.queuedCount ||
      b.slowCount - a.slowCount ||
      a.org.toLowerCase().localeCompare(b.org.toLowerCase()),
  );
}
