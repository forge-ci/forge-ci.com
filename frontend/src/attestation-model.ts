import type {
  Attestation,
  AttestationOutputLine,
  AttestationRequest,
  AttestationStageTimings,
  RecentAttestation,
} from "./api";
import { duration } from "./format";

export interface Distribution {
  readonly p50: number | null;
  readonly p95: number | null;
}

export interface CompletedAttestation {
  readonly worker: string;
  readonly session: string;
  readonly action: string;
  readonly target: string | null;
  readonly repo?: string | null;
  readonly branch?: string | null;
  readonly commit?: string | null;
  readonly exit_code: number;
  readonly started_unix_ms: number;
  readonly finished_unix_ms?: number | null;
  readonly worker_ms: number;
  readonly command_ms: number;
  readonly publication_ms: number;
  readonly lock_ms?: number | null;
  readonly preparation_ms?: number | null;
  readonly postprocessing_ms?: number | null;
}

export interface Stats {
  readonly completed: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly worker_ms: Distribution;
  readonly command_ms: Distribution;
  readonly publication_ms: Distribution;
  readonly lock_ms?: Distribution | null;
  readonly preparation_ms?: Distribution | null;
  readonly postprocessing_ms?: Distribution | null;
  readonly recent?: readonly CompletedAttestation[];
}

export interface HostAttestationView {
  readonly id: string;
  readonly label: string;
  readonly online: boolean;
  readonly lastSeen: number | null;
  readonly attestation: Attestation | undefined;
}

export type HostTelemetryState = "reporting" | "stale" | "unreachable" | "no-worker";

export interface EvaluatedHost {
  readonly view: HostAttestationView;
  readonly state: HostTelemetryState;
  readonly freshAttestation: Attestation | undefined;
  readonly staleAgeS: number | null;
}

export interface ActiveEntry {
  readonly key: string;
  readonly hostId: string;
  readonly hostLabel: string;
  readonly request: AttestationRequest;
  readonly startedAtMs: number;
  readonly elapsedMs: number;
}

export interface MergedCompletedRow {
  readonly key: string;
  readonly worker: string;
  readonly session: string;
  readonly action: string;
  readonly crate: string | null;
  readonly target: string | null;
  readonly repo: string | null;
  readonly branch: string | null;
  readonly commit: string | null;
  readonly slot: number | null;
  readonly exitCode: number;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly workerMs: number;
  readonly commandMs: number | undefined;
  readonly publicationMs: number | undefined;
  readonly lockMs: number | undefined;
  readonly preparationMs: number | undefined;
  readonly postprocessingMs: number | undefined;
  readonly outputLinesTotal: number;
  readonly outputTruncated: boolean;
  readonly outputTail: readonly AttestationOutputLine[];
  readonly source: "signal" | "worker";
}

export interface PipelineStageSpec {
  readonly id: "lock" | "prepare" | "command" | "postprocess" | "publish";
  readonly label: string;
  readonly shortLabel: string;
  readonly matchStages: readonly string[];
}

export const PAIRED_STAGES: readonly PipelineStageSpec[] = [
  { id: "lock", label: "Lock", shortLabel: "Lock", matchStages: ["lock", "setup"] },
  { id: "prepare", label: "Prepare", shortLabel: "Prep", matchStages: ["prepare"] },
  {
    id: "command",
    label: "Execute",
    shortLabel: "Exec",
    matchStages: ["command", "dylint", "gate"],
  },
  {
    id: "postprocess",
    label: "Postprocess",
    shortLabel: "Post",
    matchStages: ["postprocess", "verify"],
  },
  { id: "publish", label: "Publish", shortLabel: "Pub", matchStages: ["publish", "return"] },
];

export const GATE_STAGES: readonly {
  readonly id: string;
  readonly label: string;
  readonly matchStages: readonly string[];
}[] = [
  { id: "setup", label: "Setup", matchStages: ["setup"] },
  { id: "prepare", label: "Prepare", matchStages: ["prepare"] },
  { id: "dylint", label: "Dylint", matchStages: ["dylint"] },
  { id: "gate", label: "Gate", matchStages: ["gate"] },
  { id: "verify", label: "Verify", matchStages: ["verify"] },
  { id: "return", label: "Return", matchStages: ["return"] },
];

export const ATTESTATION_FRESH_S = 30;
export const SLOW_MULTIPLIER = 2;
const MIN_BASELINE_MS = 250;
const LOCK_WARN_MS = 2000;
const LOCK_CRIT_MS = 10000;

export function latency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${String(Math.round(ms))} ms`;
  if (ms < 10_000) {
    const secs = ms / 1000;
    const rounded = Math.round(secs * 10) / 10;
    return Number.isInteger(rounded) ? `${String(rounded)}s` : `${rounded.toFixed(1)}s`;
  }
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${String(totalSec)}s`;
  if (totalSec < 3600) {
    const mins = Math.floor(totalSec / 60);
    const rem = totalSec % 60;
    return rem === 0 ? `${String(mins)}m` : `${String(mins)}m ${String(rem).padStart(2, "0")}s`;
  }
  return duration(totalSec);
}

export function latencyPrecise(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${String(Math.round(ms))} ms`;
  if (ms < 60_000) {
    const rounded = Math.round((ms / 1000) * 10) / 10;
    return Number.isInteger(rounded) ? `${String(rounded)}s` : `${rounded.toFixed(1)}s`;
  }
  return latency(ms);
}

export function distPair(dist: Distribution | null | undefined): string {
  if (dist === null || dist === undefined) return "—";
  if (dist.p50 === null && dist.p95 === null) return "—";
  return `${latency(dist.p50)} / ${latency(dist.p95)}`;
}

export function clockFromMs(unixMs: number): string {
  return new Date(unixMs).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function shortClockFromMs(unixMs: number): string {
  return new Date(unixMs).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function isoFromMs(unixMs: number): string {
  return new Date(unixMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function shortSession(session: string): string {
  return session.length > 10 ? session.slice(0, 10) : session;
}

export function shortSha(sha: string): string {
  return sha.length > 7 ? sha.slice(0, 7) : sha;
}

export function formatOffset(tMs: number | undefined): string {
  if (tMs === undefined) return "";
  if (tMs < 1000) return `+${String(Math.round(tMs))}ms`;
  return `+${(tMs / 1000).toFixed(1)}s`;
}

export function stageDisplayLabel(stage: string | undefined): string {
  switch (stage) {
    case "lock":
      return "Lock";
    case "setup":
      return "Setup";
    case "prepare":
      return "Prepare";
    case "command":
      return "Execute";
    case "dylint":
      return "Dylint";
    case "gate":
      return "Gate";
    case "postprocess":
      return "Postprocess";
    case "verify":
      return "Verify";
    case "publish":
      return "Publish";
    case "return":
      return "Return";
    case undefined:
    default:
      return "Running";
  }
}

export function stageTimingMs(
  timings: AttestationStageTimings | undefined,
  stageId: string,
): number | undefined {
  if (timings === undefined) return undefined;
  switch (stageId) {
    case "lock":
      return timings.lockMs;
    case "prepare":
      return timings.preparationMs;
    case "command":
      return timings.commandMs;
    case "postprocess":
      return timings.postprocessingMs;
    case "publish":
      return timings.publicationMs;
    default:
      return undefined;
  }
}

export function evaluateHost(view: HostAttestationView, now: number): EvaluatedHost {
  if (!view.online) {
    return { view, state: "unreachable", freshAttestation: undefined, staleAgeS: null };
  }
  const att = view.attestation;
  if (att === undefined) {
    return { view, state: "no-worker", freshAttestation: undefined, staleAgeS: null };
  }
  const age = Math.max(0, now - att.observedAt);
  if (age > ATTESTATION_FRESH_S) {
    return { view, state: "stale", freshAttestation: undefined, staleAgeS: age };
  }
  return { view, state: "reporting", freshAttestation: att, staleAgeS: null };
}

export function activeEntryKey(hostId: string, request: AttestationRequest): string {
  return `${hostId}:${request.session ?? request.command}`;
}

export function buildActiveEntries(
  evaluated: readonly EvaluatedHost[],
  now: number,
): ActiveEntry[] {
  const active: ActiveEntry[] = [];
  for (const host of evaluated) {
    for (const req of host.freshAttestation?.requests ?? []) {
      const startedAtMs =
        req.startedAt !== undefined
          ? Math.round(req.startedAt * 1000)
          : Math.round((now - req.elapsedS) * 1000);
      active.push({
        key: activeEntryKey(host.view.id, req),
        hostId: host.view.id,
        hostLabel: host.view.label,
        request: req,
        startedAtMs,
        elapsedMs: Math.max(0, Math.round(req.elapsedS * 1000)),
      });
    }
  }
  active.sort((a, b) => b.elapsedMs - a.elapsedMs);
  return active;
}

export function mergeRecentCompleted(
  stats: Stats | null,
  evaluatedHosts: readonly EvaluatedHost[],
): MergedCompletedRow[] {
  const workerRecent = new Map<string, { host: string; rec: RecentAttestation }>();
  for (const host of evaluatedHosts) {
    for (const rec of host.freshAttestation?.recent ?? []) {
      workerRecent.set(`${host.view.id}:${rec.session}`, { host: host.view.id, rec });
    }
  }
  const rows: MergedCompletedRow[] = [];
  const seen = new Set<string>();

  for (const item of stats?.recent ?? []) {
    const k = `${item.worker}:${item.session}`;
    seen.add(k);
    const local = workerRecent.get(k)?.rec;
    const finishedAtMs =
      item.finished_unix_ms ??
      (local !== undefined
        ? Math.round(local.finishedAt * 1000)
        : item.started_unix_ms + item.worker_ms + item.publication_ms);
    rows.push({
      key: k,
      worker: item.worker,
      session: item.session,
      action: item.action,
      crate: local?.crate ?? null,
      target: item.target ?? local?.target ?? null,
      repo: item.repo ?? local?.repo ?? null,
      branch: item.branch ?? local?.branch ?? null,
      commit: item.commit ?? local?.commit ?? null,
      slot: local?.slot ?? null,
      exitCode: item.exit_code,
      startedAtMs: item.started_unix_ms,
      finishedAtMs,
      workerMs: item.worker_ms,
      commandMs: item.command_ms,
      publicationMs: item.publication_ms,
      lockMs: item.lock_ms ?? local?.timings?.lockMs,
      preparationMs: item.preparation_ms ?? local?.timings?.preparationMs,
      postprocessingMs: item.postprocessing_ms ?? local?.timings?.postprocessingMs,
      outputLinesTotal: local?.outputLinesTotal ?? 0,
      outputTruncated: local?.outputTruncated ?? false,
      outputTail: local?.outputTail ?? [],
      source: "signal",
    });
  }

  for (const [k, { host, rec }] of workerRecent) {
    if (seen.has(k)) continue;
    const startedAtMs = Math.round(rec.startedAt * 1000);
    const finishedAtMs = Math.round(rec.finishedAt * 1000);
    rows.push({
      key: k,
      worker: host,
      session: rec.session,
      action: rec.action,
      crate: rec.crate,
      target: rec.target,
      repo: rec.repo ?? null,
      branch: rec.branch ?? null,
      commit: rec.commit ?? null,
      slot: rec.slot ?? null,
      exitCode: rec.exitCode,
      startedAtMs,
      finishedAtMs,
      workerMs: rec.timings?.workerMs ?? Math.max(0, finishedAtMs - startedAtMs),
      commandMs: rec.timings?.commandMs,
      publicationMs: rec.timings?.publicationMs,
      lockMs: rec.timings?.lockMs,
      preparationMs: rec.timings?.preparationMs,
      postprocessingMs: rec.timings?.postprocessingMs,
      outputLinesTotal: rec.outputLinesTotal,
      outputTruncated: rec.outputTruncated,
      outputTail: rec.outputTail,
      source: "worker",
    });
  }

  rows.sort((a, b) => b.startedAtMs - a.startedAtMs);
  return rows.slice(0, 25);
}

export function effectiveBaselineMs(
  stats: Stats | null,
  completed: readonly MergedCompletedRow[],
): number | null {
  const fromStats = stats?.worker_ms.p50;
  if (fromStats !== null && fromStats !== undefined && fromStats > 0) return fromStats;
  if (completed.length < 2) return null;
  const sorted = completed.map((row) => row.workerMs).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? null;
}

export function isOverTypical(durationMs: number, baselineMs: number | null): boolean {
  if (baselineMs === null || baselineMs < MIN_BASELINE_MS) return false;
  return durationMs > baselineMs * SLOW_MULTIPLIER;
}

export function ratioToBaseline(durationMs: number, baselineMs: number | null): number | null {
  if (baselineMs === null || baselineMs < MIN_BASELINE_MS) return null;
  return durationMs / baselineMs;
}

export interface StageSegments {
  readonly lockMs: number;
  readonly prepareMs: number;
  readonly commandMs: number;
  readonly postprocessMs: number;
  readonly publishMs: number;
  readonly totalMs: number;
}

export function computeRowStages(row: MergedCompletedRow): StageSegments {
  const lockMs = Math.max(0, row.lockMs ?? 0);
  const prepareMs = Math.max(0, row.preparationMs ?? 0);
  const postprocessMs = Math.max(0, row.postprocessingMs ?? 0);
  const publishMs = Math.max(0, row.publicationMs ?? 0);
  const commandMs = Math.max(
    0,
    row.commandMs ?? Math.max(0, row.workerMs - lockMs - prepareMs - postprocessMs),
  );
  const sum = lockMs + prepareMs + commandMs + postprocessMs + publishMs;
  const totalMs = Math.max(row.workerMs, sum, 1);
  return { lockMs, prepareMs, commandMs, postprocessMs, publishMs, totalMs };
}

export type HealthLevel = "nominal" | "warn" | "degraded";

export interface HealthFinding {
  readonly severity: "warn" | "degraded";
  readonly text: string;
}

export interface SystemHealthVerdict {
  readonly level: HealthLevel;
  readonly title: string;
  readonly summary: string;
  readonly findings: readonly HealthFinding[];
  readonly slowCount: number;
  readonly slowActive: number;
  readonly slowCompleted: number;
  readonly passRatePct: number | null;
  readonly tailRatio: number | null;
  readonly outboxPending: number;
  readonly deliveryErrors: number;
  readonly reportingWorkers: number;
}

export function evaluateSystemHealth(
  statsKind: "loading" | "ok" | "error",
  stats: Stats | null,
  evaluated: readonly EvaluatedHost[],
  active: readonly ActiveEntry[],
  completed: readonly MergedCompletedRow[],
): SystemHealthVerdict {
  const findings: HealthFinding[] = [];
  const baselineMs = effectiveBaselineMs(stats, completed);
  const slowActive = active.filter((entry) => isOverTypical(entry.elapsedMs, baselineMs)).length;
  const slowCompleted = completed.filter((row) => isOverTypical(row.workerMs, baselineMs)).length;
  const slowCount = slowActive + slowCompleted;

  const reportingWorkers = evaluated.filter((host) => host.state === "reporting").length;
  let outboxPending = 0;
  let deliveryErrors = 0;

  if (statsKind === "error") {
    findings.push({
      severity: "degraded",
      text: "Signal 24h stats endpoint unreachable (503 / network error)",
    });
  }

  if (evaluated.length > 0 && reportingWorkers === 0) {
    findings.push({
      severity: "degraded",
      text: `0 of ${String(evaluated.length)} attestation workers reporting live telemetry`,
    });
  } else {
    for (const host of evaluated) {
      if (host.state === "unreachable") {
        findings.push({ severity: "warn", text: `${host.view.label} unreachable` });
      } else if (host.state === "stale") {
        findings.push({
          severity: "warn",
          text: `${host.view.label} telemetry stale (${duration(host.staleAgeS ?? 0)})`,
        });
      } else if (host.state === "no-worker") {
        findings.push({
          severity: "warn",
          text: `${host.view.label} has no attestation worker reporting`,
        });
      }
    }
  }

  for (const host of evaluated) {
    const pipe = host.freshAttestation?.pipeline;
    if (pipe === undefined) continue;
    outboxPending += pipe.outboxPending ?? 0;
    if (pipe.lastDeliveryError !== undefined) {
      deliveryErrors += 1;
      findings.push({
        severity: "degraded",
        text: `${host.view.label} outbox delivery fault: ${pipe.lastDeliveryError}`,
      });
    } else if (pipe.statsConfigured === false) {
      findings.push({
        severity: "warn",
        text: `${host.view.label} Signal stats delivery unconfigured`,
      });
    }
  }
  if (outboxPending > 0 && deliveryErrors === 0) {
    findings.push({
      severity: outboxPending >= 5 ? "degraded" : "warn",
      text: `${String(outboxPending)} completion${outboxPending === 1 ? "" : "s"} queued in worker outbox`,
    });
  }

  const passRatePct =
    stats !== null && stats.completed > 0
      ? Math.round((stats.succeeded / stats.completed) * 1000) / 10
      : null;

  if (stats !== null && stats.failed > 0) {
    const failRate = stats.completed > 0 ? stats.failed / stats.completed : 1;
    const recentStreak = countLeadingFailures(completed);
    if (failRate >= 0.2 || recentStreak >= 3) {
      findings.push({
        severity: "degraded",
        text: `Elevated failure rate: ${String(stats.failed)}/${String(stats.completed)} failed (${String(Math.round(failRate * 100))}%)`,
      });
    } else {
      findings.push({
        severity: "warn",
        text: `${String(stats.failed)} failed attestation${stats.failed === 1 ? "" : "s"} in 24h`,
      });
    }
  }

  const p50 = stats?.worker_ms.p50 ?? null;
  const p95 = stats?.worker_ms.p95 ?? null;
  const tailRatio = p50 !== null && p50 >= MIN_BASELINE_MS && p95 !== null ? p95 / p50 : null;
  if (tailRatio !== null && stats !== null && stats.completed >= 5) {
    if (tailRatio >= 4) {
      findings.push({
        severity: "degraded",
        text: `Severe latency skew: p95 is ${tailRatio.toFixed(1)}× p50 (${latency(p95)} vs ${latency(p50)})`,
      });
    } else if (tailRatio >= 2.5) {
      findings.push({
        severity: "warn",
        text: `Latency tail widening: p95 is ${tailRatio.toFixed(1)}× p50`,
      });
    }
  }

  if (slowCount > 0) {
    const severeSlow =
      active.some((e) => baselineMs !== null && e.elapsedMs > baselineMs * 3) ||
      completed.some((r) => baselineMs !== null && r.workerMs > baselineMs * 3);
    findings.push({
      severity: severeSlow && slowCount >= 2 ? "degraded" : "warn",
      text: `${String(slowCount)} run${slowCount === 1 ? "" : "s"} over 2× typical duration (${latency(baselineMs)} p50)`,
    });
  }

  const lockP95 = stats?.lock_ms?.p95 ?? null;
  const stuckInLock = active.filter(
    (entry) =>
      (entry.request.stage === "lock" || entry.request.stage === "setup") &&
      (entry.request.stageElapsedS ?? entry.request.elapsedS) >= 10,
  ).length;
  if (stuckInLock > 0 || (lockP95 !== null && lockP95 >= LOCK_CRIT_MS)) {
    findings.push({
      severity: "degraded",
      text:
        stuckInLock > 0
          ? `Lock contention: ${String(stuckInLock)} run waiting >10s for runner lock`
          : `Lock wait p95 elevated at ${latency(lockP95)}`,
    });
  } else if (lockP95 !== null && lockP95 >= LOCK_WARN_MS) {
    findings.push({
      severity: "warn",
      text: `Lock wait p95 at ${latency(lockP95)}`,
    });
  }

  const hasDegraded = findings.some((item) => item.severity === "degraded");
  const hasWarn = findings.some((item) => item.severity === "warn");
  const level: HealthLevel = hasDegraded ? "degraded" : hasWarn ? "warn" : "nominal";

  let title = "System nominal";
  let summary =
    evaluated.length === 0
      ? "Waiting for worker fleet telemetry…"
      : `${String(reportingWorkers)}/${String(evaluated.length)} workers reporting · outbox clear · latency within 2× p50 baseline.`;
  if (level === "degraded") {
    title = "Intervention needed · Degenerate performance or delivery fault";
    summary =
      "One or more workers, delivery pipelines, or latency/failure budgets are outside healthy bounds.";
  } else if (level === "warn") {
    title = "Attention · Minor telemetry or latency degradation";
    summary = "Pipeline is operating, but inspect the flagged workers or slow runs below.";
  }

  return {
    level,
    title,
    summary,
    findings,
    slowCount,
    slowActive,
    slowCompleted,
    passRatePct,
    tailRatio,
    outboxPending,
    deliveryErrors,
    reportingWorkers,
  };
}

function countLeadingFailures(completed: readonly MergedCompletedRow[]): number {
  let count = 0;
  for (const row of completed) {
    if (row.exitCode !== 0) count += 1;
    else break;
  }
  return count;
}
