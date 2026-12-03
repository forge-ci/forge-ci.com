import { duration } from "../format";
import { formatClock, fromUnixSeconds } from "../time";
import {
  clampPct,
  formatHoldReason,
  FRESH_HEARTBEAT_S,
  MAX_HEARTBEAT_AGE_S,
  MIN_SAMPLES_FOR_ALERT,
  OVER_TYPICAL_MULTIPLIER,
  type EtaBasis,
  type HostGroupSummaryView,
  type HostLaneInput,
  type HostLaneView,
  type JobEtaInput,
  type QuickSlotsInput,
  type RuntimeBand,
  type RuntimeEtaView,
  type RuntimeMetricInput,
  type RuntimeMetricView,
  type SlotsSummaryView,
} from "./view-types";

const ETA_BASIS_LABELS: Readonly<Record<EtaBasis, string>> = {
  step_profile: "step profile",
  job_survival: "job history",
  queue_plus_job: "queue + job history",
};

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
        tooltip: `${parts.join(" · ")}. Lane caps are per-org concurrency limits on a shared host.`,
      };
    });
}

function computePhysicalWorkerCapacity(active: readonly HostLaneInput[]): number {
  const hostCap = new Map<string, number>();
  for (const entry of active) {
    const prev = hostCap.get(entry.host) ?? 0;
    if (entry.max > prev) hostCap.set(entry.host, entry.max);
  }
  let total = 0;
  for (const cap of hostCap.values()) total += cap;
  return total;
}

function formatSlotsCaption(input: {
  readonly servingBusy: number;
  readonly drainingBusy: number;
  readonly laneCount: number;
  readonly hostCount: number;
  readonly stale: boolean;
}): string {
  const staleSuffix = input.stale ? " · stale" : "";
  if (input.drainingBusy > 0) {
    return `${String(input.servingBusy)} serving · ${String(input.drainingBusy)} draining${staleSuffix}`;
  }
  const lanes = `${String(input.laneCount)} ${input.laneCount === 1 ? "lane" : "lanes"}`;
  const hosts = `${String(input.hostCount)} ${input.hostCount === 1 ? "host" : "hosts"}`;
  return `${lanes} · ${hosts}${staleSuffix}`;
}

export function buildSlotsSummaryView(
  hosts: readonly HostLaneInput[] | null,
  quick?: QuickSlotsInput | null,
): SlotsSummaryView {
  const active = hosts?.filter((entry) => entry.age_s <= MAX_HEARTBEAT_AGE_S) ?? [];
  const quickDisplay =
    quick !== null && quick !== undefined && quick.total > 0
      ? `${String(quick.busy)}/${String(quick.total)}`
      : "—";
  if (active.length === 0) {
    return {
      display: "—",
      caption: "Capacity unavailable",
      totalBusy: null,
      totalCapacity: null,
      servingBusy: 0,
      drainingBusy: 0,
      quickDisplay,
      workerDisplay: "—",
      rows: [
        { label: "Quick/admin", value: quickDisplay },
        { label: "Workers", value: "—" },
      ],
      stale: quick?.stale === true,
    };
  }
  const stale = active.some((entry) => entry.age_s > FRESH_HEARTBEAT_S) || quick?.stale === true;
  let servingBusy = 0;
  let drainingBusy = 0;
  for (const entry of active) {
    if (entry.hold === null || entry.hold === undefined) servingBusy += entry.busy;
    else drainingBusy += entry.busy;
  }
  const totalBusy = servingBusy + drainingBusy;
  const totalCapacity = computePhysicalWorkerCapacity(active);
  const workerDisplay =
    totalCapacity > 0 ? `${String(totalBusy)}/${String(totalCapacity)}` : String(totalBusy);
  const hostCount = new Set(active.map((entry) => entry.host)).size;
  const caption = formatSlotsCaption({
    servingBusy,
    drainingBusy,
    laneCount: active.length,
    hostCount,
    stale,
  });
  return {
    display: workerDisplay,
    caption,
    totalBusy,
    totalCapacity,
    servingBusy,
    drainingBusy,
    quickDisplay,
    workerDisplay,
    rows: [
      { label: "Quick/admin", value: quickDisplay },
      { label: "Workers", value: workerDisplay },
    ],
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
  return {
    host,
    isDell,
    runningCount,
    heartbeatAgeS,
    heartbeatState: anyStale ? "stale" : "fresh",
    holdReason,
    lanes: buildHostLaneViews(host, activeLanes),
  };
}

function buildQueueEtaView(
  eta: JobEtaInput,
  remainingP50: number,
  basisText: string,
): RuntimeEtaView {
  const waitS = eta.queue_wait_p50_s ?? 0;
  const runS = Math.max(0, remainingP50 - waitS);
  const text =
    waitS >= 30 ? `~${duration(waitS)} wait + ~${duration(runS)} run` : `~${duration(runS)} run`;
  const finishText =
    eta.finish_at_p50 !== null
      ? `Est. finish ${formatClock(fromUnixSeconds(eta.finish_at_p50))} · `
      : "";
  return { text, tooltip: `${finishText}${text} · ${basisText}`, tone: "normal" };
}

function buildRunningEtaView(
  eta: JobEtaInput,
  remainingP50: number,
  basisText: string,
): RuntimeEtaView {
  const p50 = Math.max(1, remainingP50);
  const p95 = eta.remaining_p95_s;
  const wideRange = p95 !== null && p95 > p50 * 1.8 && p95 - p50 >= 120;
  const text = wideRange ? `~${duration(p50)}–${duration(p95)} left` : `~${duration(p50)} left`;
  const finishText =
    eta.finish_at_p50 !== null
      ? `Est. finish ${formatClock(fromUnixSeconds(eta.finish_at_p50))}`
      : `Est. ${text}`;
  const rangeText = p95 !== null && p95 > p50 ? ` (p95 ${duration(p95)} left)` : "";
  const totalRem = eta.total_remaining_steps ?? 0;
  const stepText =
    totalRem > 0
      ? ` · ${String(eta.matched_steps ?? 0)}/${String(totalRem)} remaining steps matched`
      : "";
  return { text, tooltip: `${finishText}${rangeText}${stepText} · ${basisText}`, tone: "normal" };
}

export function buildRuntimeEtaView(eta: JobEtaInput | null | undefined): RuntimeEtaView | null {
  if (eta === null || eta === undefined || eta.confidence === "unavailable") return null;
  const overdueS = eta.overdue_s ?? null;
  const samples = eta.samples ?? 0;
  const sampleText = samples > 0 ? ` · ${String(samples)} runs` : "";
  const basisText = `${ETA_BASIS_LABELS[eta.basis]} (${eta.confidence} confidence${sampleText})`;

  if (overdueS !== null && overdueS > 0 && eta.remaining_p50_s === null) {
    return {
      text: `past p95 (+${duration(overdueS)})`,
      tooltip: `Running ${duration(overdueS)} past historical p95 · ${basisText}`,
      tone: "overdue",
    };
  }
  if (eta.remaining_p50_s === null) return null;
  if (eta.basis === "queue_plus_job") {
    return buildQueueEtaView(eta, eta.remaining_p50_s, basisText);
  }
  return buildRunningEtaView(eta, eta.remaining_p50_s, basisText);
}

function classifyRuntimeBand(
  elapsedS: number,
  p50S: number,
  p95S: number | null,
  samples: number,
): { readonly band: RuntimeBand; readonly statusTag: string | null; readonly desc: string } {
  const canAlert = samples === 0 || samples >= MIN_SAMPLES_FOR_ALERT;
  if (canAlert && p95S !== null && elapsedS > p95S) {
    if (elapsedS > p50S * OVER_TYPICAL_MULTIPLIER) {
      return { band: "over_typical", statusTag: ">2× p50", desc: "over 2× p50 and p95" };
    }
    return { band: "over_p95", statusTag: ">p95", desc: "over p95" };
  }
  if (canAlert && p95S === null && elapsedS > p50S * OVER_TYPICAL_MULTIPLIER) {
    return { band: "over_typical", statusTag: ">2× p50", desc: "over 2× p50" };
  }
  if (elapsedS > p50S) return { band: "elevated", statusTag: null, desc: "above p50" };
  return { band: "normal", statusTag: null, desc: "within p50" };
}

function buildNoBaselineMetricView(
  input: RuntimeMetricInput,
  primaryText: string,
  etaView: RuntimeEtaView | null,
): RuntimeMetricView {
  const { elapsedS, p50S, p95S, samples } = input;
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

export function buildRuntimeMetricView(input: RuntimeMetricInput): RuntimeMetricView {
  const { elapsedS, p50S, p95S, samples, eta } = input;
  const etaView = buildRuntimeEtaView(eta);
  const primaryText = elapsedS === null ? "—" : duration(elapsedS);
  if (elapsedS === null || p50S === null || p50S <= 0) {
    return buildNoBaselineMetricView(input, primaryText, etaView);
  }
  const distinctP95 = p95S !== null && p95S > p50S && (samples === 0 || samples >= 2) ? p95S : null;
  const scaleMaxS =
    distinctP95 !== null
      ? Math.max(elapsedS, distinctP95 * 1.25, p50S * 2.2, 1)
      : Math.max(elapsedS, p50S * 2.5, 1);
  const { band, statusTag, desc } = classifyRuntimeBand(elapsedS, p50S, distinctP95, samples);
  const baselineText =
    distinctP95 !== null
      ? `p50 ${duration(p50S)} · p95 ${duration(distinctP95)}`
      : `p50 ${duration(p50S)}`;
  const sampleSuffix =
    samples > 0 ? ` (${String(samples)} recent ${samples === 1 ? "run" : "runs"})` : "";
  const baseTooltip = `Runtime ${primaryText} (${desc}) · ${baselineText}${sampleSuffix}`;
  const tooltip = etaView !== null ? `${baseTooltip} · ${etaView.tooltip}` : baseTooltip;

  return {
    elapsedS,
    p50S,
    p95S: distinctP95,
    samples,
    band,
    scaleMaxS,
    fillPct: clampPct((elapsedS / scaleMaxS) * 100),
    p50Pct: clampPct((p50S / scaleMaxS) * 100),
    p95Pct: distinctP95 !== null ? clampPct((distinctP95 / scaleMaxS) * 100) : null,
    primaryText,
    baselineText,
    statusTag,
    eta: etaView,
    ariaLabel: tooltip,
    tooltip,
  };
}
