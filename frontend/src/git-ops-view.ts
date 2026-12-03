import { duration } from "./format";

export const FRESH_HEARTBEAT_S = 30;
export const MAX_HEARTBEAT_AGE_S = 120;
export const OVER_TYPICAL_MULTIPLIER = 2;

export type HeartbeatState = "fresh" | "stale" | "unavailable";

export type RuntimeBand = "no_baseline" | "normal" | "elevated" | "over_p95" | "over_typical";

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

export function buildRuntimeMetricView(input: RuntimeMetricInput): RuntimeMetricView {
  const { elapsedS, p50S, p95S, samples } = input;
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
      ariaLabel: label,
      tooltip: label,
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
  const tooltip = `Runtime ${primaryText} (${bandDescription}) · ${baselineText}${sampleSuffix}`;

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
    ariaLabel: tooltip,
    tooltip,
  };
}
