// What the top of the Attestations tab shows, as plain values.
import {
  type ActiveEntry,
  type Distribution,
  distPair,
  type EvaluatedHost,
  latency,
  type Stats,
  type SystemHealthVerdict,
} from "../../attestation-model";
import { duration, pct } from "../../format";
import { formatRelativeAge } from "../../time";
import type { StageKey } from "./styles";

export type ViewFilter = "all" | "active" | "completed" | "failed" | "slow";
export type StatsKind = "loading" | "ok" | "error";
type Tone = "ok" | "warn" | "danger";

export interface KpiSpec {
  readonly label: string;
  readonly value: string;
  readonly caption: string;
  /** Cards with a view are buttons that filter the tables to it. */
  readonly filterView?: ViewFilter;
  readonly tone?: Tone;
}

export interface SummaryInput {
  readonly stats: Stats | null;
  readonly statsKind: StatsKind;
  readonly evaluated: readonly EvaluatedHost[];
  readonly active: readonly ActiveEntry[];
  readonly verdict: SystemHealthVerdict;
}

function completedCard({ stats, statsKind, verdict }: SummaryInput): KpiSpec {
  const pending = statsKind === "loading" ? "…" : "—";
  const fallback = statsKind === "error" ? "Signal unavailable" : "24h rolling window";
  return {
    label: "Completed · 24h",
    value: stats === null ? pending : String(stats.completed),
    caption:
      verdict.passRatePct === null
        ? fallback
        : `${String(verdict.passRatePct)}% pass · ${String(stats?.succeeded ?? 0)} ok`,
    filterView: "completed",
  };
}

function failedCard({ stats, verdict }: SummaryInput): KpiSpec {
  const { outcomes } = verdict;
  const label = outcomes.hasClassifiedOutcomes ? "Worker faults · 24h" : "Failed · 24h";
  if (stats === null) {
    return { label, value: "—", caption: "Signal stats pending", filterView: "failed", tone: "ok" };
  }
  if (!outcomes.hasClassifiedOutcomes) {
    return {
      label,
      value: String(stats.failed),
      caption: `Of ${String(stats.completed)} completions`,
      filterView: "failed",
      tone: stats.failed > 0 ? "warn" : "ok",
    };
  }
  const tone = outcomes.workerFaults > 0 ? "danger" : outcomes.commandFailures > 0 ? "warn" : "ok";
  return {
    label,
    value: String(outcomes.workerFaults),
    caption: `${String(outcomes.commandFailures)} command failed · of ${String(stats.completed)}`,
    filterView: "failed",
    tone,
  };
}

function slowCard({ verdict }: SummaryInput): KpiSpec {
  const idle = verdict.baselines.isHomogeneous ? "Duration >2× p50" : "Duration >2× class p50";
  return {
    label: "Over 2× p50",
    value: String(verdict.slowCount),
    caption:
      verdict.slowActive > 0
        ? `${String(verdict.slowCompleted)} completed · ${String(verdict.slowActive)} active`
        : idle,
    filterView: "slow",
    tone: verdict.slowCount > 0 ? "warn" : "ok",
  };
}

function outboxCard({ statsKind, evaluated, verdict }: SummaryInput): KpiSpec {
  const faulted = verdict.deliveryErrors > 0;
  const unknown = evaluated.every((host) => host.freshAttestation?.pipeline === undefined);
  const queued = unknown ? "—" : `${String(verdict.outboxPending)} queued`;
  const tone = faulted ? "danger" : verdict.outboxPending > 0 ? "warn" : "ok";
  const healthy = faulted
    ? `${String(verdict.deliveryErrors)} worker delivery fault`
    : "Worker → Signal POST";
  return {
    label: "Outbox & Signal",
    value: faulted ? `Fault (${String(verdict.outboxPending)})` : queued,
    caption: statsKind === "error" ? "Signal stats unreachable" : healthy,
    tone: statsKind === "error" ? "danger" : tone,
  };
}

/** The six headline cards, in display order. */
export function kpiSpecs(input: SummaryInput): KpiSpec[] {
  const { stats, evaluated, active, verdict } = input;
  const totalCpu = evaluated.reduce((sum, h) => sum + (h.freshAttestation?.cpuPct ?? 0), 0);
  const tail = verdict.tailRatio;
  return [
    {
      label: "Active now",
      value: String(active.length),
      caption: `${String(verdict.reportingWorkers)}/${String(evaluated.length)} workers · CPU ${pct(totalCpu)}`,
      filterView: "active",
    },
    completedCard(input),
    failedCard(input),
    slowCard(input),
    {
      label: "Duration p50 / p95",
      value: distPair(stats?.worker_ms),
      caption:
        tail === null
          ? `Command ${distPair(stats?.command_ms)}`
          : `Tail ${tail.toFixed(1)}× · Lock p95 ${latency(stats?.lock_ms?.p95)}`,
      tone: tail !== null && tail >= 3 ? "warn" : "ok",
    },
    outboxCard(input),
  ];
}

export interface StageRow {
  readonly label: string;
  /** Which stage color the row uses, shared with the chart and the stage chips. */
  readonly stage: StageKey;
  readonly dist: string;
  /** Width of the latency-share bar, 0 to 100. */
  readonly sharePct: number;
  readonly activeCount: number;
  readonly warn: boolean;
}

const STAGES: readonly {
  readonly label: string;
  readonly stage: StageKey;
  readonly dist: (stats: Stats) => Distribution | null | undefined;
  /** Live stage names counted under this row; `undefined` is a request with no stage yet. */
  readonly live: readonly (string | undefined)[];
  readonly warnP95Ms?: number;
}[] = [
  {
    label: "Lock",
    stage: "lock",
    dist: (s) => s.lock_ms,
    live: ["lock", "setup"],
    warnP95Ms: 2000,
  },
  {
    label: "Prepare",
    stage: "prepare",
    dist: (s) => s.preparation_ms,
    live: ["prepare"],
  },
  {
    label: "Execute",
    stage: "command",
    dist: (s) => s.command_ms,
    live: ["command", "dylint", "gate", undefined],
  },
  {
    label: "Postprocess",
    stage: "post",
    dist: (s) => s.postprocessing_ms,
    live: ["postprocess", "verify"],
  },
  {
    label: "Publish",
    stage: "publish",
    dist: (s) => s.publication_ms,
    live: ["publish", "return"],
    warnP95Ms: 5000,
  },
];

/** One row per pipeline stage: its share of the summed p50, and live occupancy. */
export function stageRows(stats: Stats | null, active: readonly ActiveEntry[]): StageRow[] {
  const dists = STAGES.map((stage) => (stats === null ? undefined : stage.dist(stats)));
  const totalP50 = Math.max(
    1,
    dists.reduce((sum, dist) => sum + (dist?.p50 ?? 0), 0),
  );
  return STAGES.map((stage, index) => {
    const dist = dists[index];
    const p50 = dist?.p50;
    return {
      label: stage.label,
      stage: stage.stage,
      dist: distPair(dist),
      sharePct:
        p50 === null || p50 === undefined ? 0 : Math.min(100, Math.max(2, (p50 / totalP50) * 100)),
      activeCount: active.filter((entry) => stage.live.includes(entry.request.stage)).length,
      warn: stage.warnP95Ms !== undefined && (dist?.p95 ?? 0) >= stage.warnP95Ms,
    };
  });
}

export interface FleetRow {
  readonly id: string;
  readonly label: string;
  readonly pill: "live" | "stale" | "none";
  readonly state: string;
  readonly version: string;
  readonly active: string;
  readonly cpu: string;
  readonly outbox: string;
  readonly outboxWarn: boolean;
  readonly delivery:
    | { readonly kind: "fault"; readonly short: string; readonly error: string }
    | { readonly kind: "warn" | "text"; readonly text: string };
}

function hostState(host: EvaluatedHost): Pick<FleetRow, "pill" | "state"> {
  switch (host.state) {
    case "reporting":
      return { pill: "live", state: "Reporting" };
    case "stale":
      return { pill: "stale", state: `Stale ${duration(host.staleAgeS ?? 0)}` };
    case "no-worker":
      return { pill: "stale", state: "No worker" };
    case "unreachable":
      return { pill: "none", state: "Unreachable" };
    case "scheduled-off":
      return { pill: "none", state: "Scheduled off" };
  }
}

function delivery(host: EvaluatedHost, now: number): FleetRow["delivery"] {
  const pipe = host.freshAttestation?.pipeline;
  if (pipe?.lastDeliveryError !== undefined) {
    const code = /\bHTTP\s+(\d{3})\b/i.exec(pipe.lastDeliveryError)?.[1];
    return {
      kind: "fault",
      short: code === undefined ? "Fault" : `HTTP ${code}`,
      error: pipe.lastDeliveryError,
    };
  }
  if (pipe?.statsConfigured === false) return { kind: "warn", text: "Unconfigured" };
  if (pipe?.lastDeliveryOkAt !== undefined) {
    const age = Math.max(0, now - pipe.lastDeliveryOkAt);
    return { kind: "text", text: `OK · ${formatRelativeAge(age)}` };
  }
  return { kind: "text", text: pipe?.statsConfigured === true ? "Configured" : "—" };
}

export function fleetRows(evaluated: readonly EvaluatedHost[], now: number): FleetRow[] {
  return evaluated.map((host) => {
    const att = host.freshAttestation;
    const pipe = att?.pipeline;
    return {
      id: host.view.id,
      label: host.view.label,
      ...hostState(host),
      version: pipe?.workerVersion === undefined ? "—" : `v${pipe.workerVersion}`,
      active: att === undefined ? "—" : String(att.running),
      cpu: att === undefined ? "—" : pct(att.cpuPct),
      outbox: pipe?.outboxPending === undefined ? "—" : `${String(pipe.outboxPending)} queued`,
      outboxWarn: (pipe?.outboxPending ?? 0) > 0,
      delivery: delivery(host, now),
    };
  });
}
