// What the runner summary on the Utilization tab shows, as plain values.
import type {
  AdminJobs,
  Attestation,
  HostInfo,
  HostPowerStatus,
  HostSlots,
  Sample,
  SlotBreakdown,
} from "../../api";
import type { SampleList } from "../../telemetry-store";
import { celsius, duration, pct, rate, ratio, watts } from "../../format";
import type { Hardware } from "../../hardware";
import type { DeployModeStatus } from "../../host-telemetry";
import type { NetworkDownloadsSummary } from "../../net-downloads";
import {
  formatOperatingHoursBadge,
  isScheduledOffNow,
  type HostOperatingHours,
} from "../../operating-hours";
import { seriesSlot } from "../../series-color";
import { formatDateTime, formatRelativeAge, fromUnixSeconds } from "../../time";
import { ONLINE_AFTER_S } from "../hosts/model";
import {
  deployPill,
  powerBadgePill,
  powerProfileLabel,
  type PillView,
} from "../hosts/telemetry-model";

export const STALE_AFTER = Object.freeze({
  /** A runner's slot count is trusted for this long after it was reported. */
  capacityS: 5 * 60,
  runnerJobsS: 30,
  attestationS: 30,
  powerS: 60,
} as const);
/** Longer request lists end with "+N more in Attestations tab". */
export const MAX_LISTED_REQUESTS = 6;

export interface RunnerSummaryInput {
  readonly hosts: readonly HostInfo[];
  /** Newest sample per runner host, including ones older than the chart window. */
  readonly runnerSamples: ReadonlyMap<string, Sample>;
  readonly slotBreakdown?: SlotBreakdown | undefined;
  readonly samples: ReadonlyMap<string, SampleList>;
  readonly hardware: ReadonlyMap<string, Hardware>;
  readonly deployModes: ReadonlyMap<string, DeployModeStatus>;
  readonly powers?: ReadonlyMap<string, HostPowerStatus>;
  readonly operatingHours?: ReadonlyMap<string, HostOperatingHours>;
  readonly adminJobs: AdminJobs | undefined;
  readonly downloads: (hostId: string) => NetworkDownloadsSummary;
  /** Server time in seconds. */
  readonly now: number;
}

export interface AdminView {
  /** Running one-shot units plus busy quick runners; "—" before the first snapshot. */
  readonly running: string;
  readonly counts: readonly (readonly [label: string, value: string])[];
  readonly hasFailed: boolean;
  readonly freshness: string;
  /** Lines of the details dialog, in order. */
  readonly lines: readonly { readonly text: string; readonly failed: boolean }[];
  readonly runs: readonly { readonly text: string; readonly failed: boolean }[];
}

export interface HostLoadView {
  readonly id: string;
  readonly label: string;
  /** 1-based chart series number, for the color of the downloads dot. */
  readonly series: number;
  /** Present when the host reports per-resource network telemetry. */
  readonly downloads?: { readonly active: boolean; readonly text: string };
  /** Present while a deploy is in any phase but idle. */
  readonly deploy?: { readonly pill: PillView; readonly title?: string };
  /** Present when the host reports fresh power telemetry. */
  readonly power?: { readonly pill: PillView; readonly title?: string };
  /** Present ONLY when the host has a non-24/7 operating-hours schedule. */
  readonly operatingHours?: string;
  /** True when the host is intentionally powered off under its schedule. */
  readonly scheduledOff?: boolean;
  readonly hardware: Hardware | undefined;
  readonly ci: string;
  readonly detail: string | undefined;
  readonly attestation: Attestation | undefined;
  readonly slots: HostSlots | undefined;
  /** Present for the admin droplet, which shows admin jobs instead of CI load. */
  readonly admin?: AdminView;
}

export interface FleetPowerView {
  readonly reportingHosts: number;
  readonly cpuPowerText: string;
  readonly chassisPowerText?: string;
  readonly circuitText?: string;
  readonly circuitHeadroomText?: string;
  readonly circuitWarn: boolean;
  readonly tdpReductionText?: string;
  readonly driftedHosts: number;
}

export interface RunnerSummaryView {
  /** The running-jobs total, "Unavailable", or a partial total. */
  readonly total: string;
  readonly fleet: SlotBreakdown["fleet"] | undefined;
  readonly fleetPower?: FleetPowerView;
  readonly loads: readonly HostLoadView[];
}

function fresh<T extends { readonly observedAt: number }>(
  value: T | undefined,
  now: number,
  maxAgeS: number,
): T | undefined {
  if (value === undefined) return undefined;
  const age = now - value.observedAt;
  return age >= 0 && age <= maxAgeS ? value : undefined;
}

function recentAttestation(sample: Sample | undefined, now: number): Attestation | undefined {
  const attestation = sample?.attestation;
  return attestation !== undefined && now - attestation.observedAt <= STALE_AFTER.attestationS
    ? attestation
    : undefined;
}

export function adminView(jobs: AdminJobs | undefined, now: number): AdminView {
  const units = jobs?.units ?? [];
  const names = (list: readonly { readonly name: string }[]): string =>
    list.map((unit) => unit.name).join(", ");
  const running = units.filter((unit) => unit.oneshot && unit.active === "activating");
  const services = units.filter(
    (unit) => unit.name.endsWith(".service") && unit.active === "active",
  );
  const timers = units.filter((unit) => unit.name.endsWith(".timer") && unit.active === "active");
  const failed = units.filter((unit) => unit.active === "failed");
  const count = (value: number): string => (jobs === undefined ? "—" : String(value));
  const age = Math.max(0, now - (jobs?.observedAt ?? 0));

  const lines: { text: string; failed: boolean }[] = [];
  if (jobs === undefined) lines.push({ text: "Awaiting admin snapshot", failed: false });
  if (failed.length > 0) lines.push({ text: `Failed · ${names(failed)}`, failed: true });
  if (running.length > 0) lines.push({ text: `Running now · ${names(running)}`, failed: false });
  if (services.length > 0) lines.push({ text: `Services up · ${names(services)}`, failed: false });
  if (timers.length > 0) lines.push({ text: `Active timers · ${names(timers)}`, failed: false });

  const runs = units
    .flatMap((unit) => (unit.lastRun === null ? [] : [{ name: unit.name, run: unit.lastRun }]))
    .sort((a, b) => b.run.finishedAt - a.run.finishedAt)
    .map(({ name, run }) => {
      const status =
        run.exitStatus === null || run.exitStatus === 0
          ? run.result
          : `${run.result} (exit ${String(run.exitStatus)})`;
      const elapsed = run.durationS < 10 ? `${run.durationS.toFixed(2)}s` : duration(run.durationS);
      const finished = formatDateTime(fromUnixSeconds(run.finishedAt));
      return {
        text: `${name} · ${status} · ${elapsed} · ${finished}`,
        failed: run.result !== "success",
      };
    });

  return {
    running: jobs === undefined ? "—" : String(running.length + jobs.quickBusy),
    counts: [
      [
        "Quick runners",
        jobs === undefined ? "—" : `${String(jobs.quickBusy)} / ${String(jobs.quickOnline)}`,
      ],
      ["Services up", count(services.length)],
      ["Timers active", count(timers.length)],
      ["Failed", count(failed.length)],
    ],
    hasFailed: failed.length > 0,
    freshness:
      jobs === undefined
        ? "Awaiting admin snapshot"
        : `${age > ONLINE_AFTER_S ? "Stale · " : ""}Last observed ${formatRelativeAge(age)}`,
    lines,
    runs,
  };
}

/** "CPU 29% (busy 27% · iowait 2.3%) · Peak core 85% · 83.0 °C · 192 W · Load 0.47 per CPU". */
function cpuDetail(live: Sample, power: HostPowerStatus | undefined): string {
  const counters = live.diagnostics?.counters;
  const split =
    counters?.cpu_on_pct !== undefined && counters.cpu_iowait_pct !== undefined
      ? ` (busy ${pct(counters.cpu_on_pct)} · iowait ${pct(counters.cpu_iowait_pct)})`
      : "";
  const peak =
    counters?.cpu_max_core_pct === undefined
      ? ""
      : ` · Peak core ${pct(counters.cpu_max_core_pct)}`;
  const temp =
    counters?.cpu_temp_max_c === undefined ? "" : ` · ${celsius(counters.cpu_temp_max_c)}`;
  const powerW = power?.cpu_power_w ?? counters?.cpu_power_w;
  const powerText = powerW === undefined ? "" : ` · ${watts(powerW)}`;
  return `CPU ${pct(live.cpu_pct)}${split}${peak}${temp}${powerText} · Load ${ratio(live.load1 / live.cpu_count)} per CPU`;
}

function downloadsView(summary: NetworkDownloadsSummary): HostLoadView["downloads"] {
  if (!summary.hasTelemetry) return undefined;
  const active = summary.hoverMode === "live" || summary.hoverMode === "recent";
  if (!active) return { active, text: "↓ Idle" };
  return {
    active,
    text:
      summary.live.totalRxBps > 0
        ? `↓ ${rate(summary.live.totalRxBps)}`
        : `↓ ${rate(summary.live.totalCachedBps)} cache`,
  };
}

function deployView(status: DeployModeStatus | undefined): HostLoadView["deploy"] {
  if (status === undefined || status.phase === "idle") return undefined;
  const details = [status.ref, status.reason, status.last_error].filter((part) => part !== null);
  return {
    pill: deployPill(status, "Deploy"),
    ...(details.length > 0 ? { title: details.join(" · ") } : {}),
  };
}

function freshPower(
  input: RunnerSummaryInput,
  hostId: string,
  live: Sample | undefined,
): HostPowerStatus | undefined {
  if (live === undefined) return undefined;
  const power = input.powers?.get(hostId) ?? live.power;
  if (power === undefined) return undefined;
  const age = input.now - power.observed_at;
  return age >= -STALE_AFTER.powerS && age <= STALE_AFTER.powerS ? power : undefined;
}

function powerView(power: HostPowerStatus | undefined): HostLoadView["power"] {
  if (power === undefined) return undefined;
  const details: string[] = [powerProfileLabel(power.profile)];
  if (power.cpu_cap_w !== null) details.push(`${watts(power.cpu_cap_w)} cap`);
  if (power.tdp_reduction_pct !== null && power.tdp_reduction_pct > 0) {
    details.push(`-${pct(power.tdp_reduction_pct)} TDP`);
  }
  if (power.chassis_power_w !== null) details.push(`chassis ${watts(power.chassis_power_w)}`);
  if (power.policy_drift) details.push("policy drifted");
  return {
    pill: powerBadgePill(power),
    title: details.join(" · "),
  };
}

function computeCircuitSummary(active: readonly HostPowerStatus[]): {
  readonly circuitText?: string;
  readonly circuitHeadroomText?: string;
  readonly circuitWarn: boolean;
} {
  const limits = new Map<string, number>();
  const draws = new Map<string, number>();
  const names = new Set<string>();
  active.forEach((power, index) => {
    const limit = power.circuit_max_continuous_w;
    if (limit === null || limit <= 0) return;
    const key = power.circuit_name ?? `__host_${String(index)}`;
    if (power.circuit_name !== null) names.add(power.circuit_name);
    limits.set(key, Math.max(limits.get(key) ?? 0, limit));
    const draw = power.chassis_power_w ?? power.cpu_power_w;
    if (draw !== null) draws.set(key, (draws.get(key) ?? 0) + draw);
  });
  if (limits.size === 0) return { circuitWarn: false };
  const limitW = [...limits.values()].reduce((acc, v) => acc + v, 0);
  const label = names.size === 1 ? [...names][0] : undefined;
  const circuitText =
    label !== undefined ? `${label} (${watts(limitW)} max)` : `${watts(limitW)} max`;
  if (draws.size === 0 || limitW <= 0) return { circuitText, circuitWarn: false };
  const drawW = [...draws.values()].reduce((acc, v) => acc + v, 0);
  const headroom = ((limitW - drawW) / limitW) * 100;
  return {
    circuitText,
    circuitHeadroomText: `${String(Math.round(headroom))}% headroom`,
    circuitWarn: headroom < 20,
  };
}

function computeTdpReductionText(active: readonly HostPowerStatus[]): string | undefined {
  let savedTotal = 0;
  let baselineTotal = 0;
  const explicit: number[] = [];
  for (const power of active) {
    if (power.cpu_baseline_tdp_w !== null && power.cpu_cap_w !== null) {
      baselineTotal += power.cpu_baseline_tdp_w;
      savedTotal += Math.max(0, power.cpu_baseline_tdp_w - power.cpu_cap_w);
    }
    if (power.tdp_reduction_pct !== null) explicit.push(power.tdp_reduction_pct);
  }
  const avgReduction =
    explicit.length > 0
      ? explicit.reduce((acc, v) => acc + v, 0) / explicit.length
      : baselineTotal > 0
        ? (savedTotal / baselineTotal) * 100
        : undefined;
  if (avgReduction === undefined || avgReduction <= 0) return undefined;
  return savedTotal > 0
    ? `-${pct(avgReduction)} TDP (${watts(savedTotal)} saved)`
    : `-${pct(avgReduction)} TDP`;
}

function fleetPowerSummary(input: RunnerSummaryInput): FleetPowerView | undefined {
  const active: HostPowerStatus[] = [];
  for (const host of input.hosts) {
    const live = liveSample(input, host.id);
    const power = freshPower(input, host.id, live);
    if (power !== undefined) active.push(power);
  }
  if (active.length === 0) return undefined;

  let cpuTotal = 0;
  let chassisTotal = 0;
  let hasChassis = false;
  let driftedHosts = 0;
  for (const power of active) {
    if (power.cpu_power_w !== null) cpuTotal += power.cpu_power_w;
    if (power.chassis_power_w !== null) {
      chassisTotal += power.chassis_power_w;
      hasChassis = true;
    }
    if (power.policy_drift) driftedHosts += 1;
  }

  const circuit = computeCircuitSummary(active);
  const tdpReductionText = computeTdpReductionText(active);
  return {
    reportingHosts: active.length,
    cpuPowerText: watts(cpuTotal),
    ...(hasChassis ? { chassisPowerText: watts(chassisTotal) } : {}),
    ...circuit,
    ...(tdpReductionText === undefined ? {} : { tdpReductionText }),
    driftedHosts,
  };
}

function ciText(running: number | null, slots: number | null): string {
  if (slots === null) return String(running ?? "Unavailable");
  return `${String(running ?? "—")} / ${String(slots)}`;
}

/** Running requests over the worker's slot limit; the bare count while the limit is unknown. */
export function attestationText(attestation: Attestation): string {
  return ciText(attestation.running, attestation.slots ?? null);
}

/** The host's latest sample, while the host still counts as live. */
function liveSample(input: RunnerSummaryInput, hostId: string): Sample | undefined {
  const latest = input.samples.get(hostId)?.at(-1);
  return latest !== undefined && input.now - latest.ts <= ONLINE_AFTER_S ? latest : undefined;
}

/** The parts every host has; `hostLoad` adds the optional ones. */
function baseLoad(input: RunnerSummaryInput, host: HostInfo, series: number): HostLoadView {
  const { now } = input;
  const runner = input.runnerSamples.get(host.id);
  const slots = fresh(runner?.runnerCapacity, now, STALE_AFTER.capacityS)?.slots ?? null;
  const running = fresh(runner?.runnerJobs, now, STALE_AFTER.runnerJobsS)?.count ?? null;
  const live = liveSample(input, host.id);
  const power = freshPower(input, host.id, live);
  const breakdown = input.slotBreakdown?.hosts.find((item) => item.host === host.id);
  return {
    id: host.id,
    label: host.label,
    series,
    hardware: input.hardware.get(host.id),
    ci: ciText(running, slots),
    detail: live === undefined ? undefined : cpuDetail(live, power),
    attestation: recentAttestation(runner ?? live, now),
    slots: breakdown,
  };
}

function hostLoad(input: RunnerSummaryInput, host: HostInfo, series: number): HostLoadView {
  const downloads = downloadsView(input.downloads(host.id));
  const deploy = deployView(input.deployModes.get(host.id));
  const live = liveSample(input, host.id);
  const power = powerView(freshPower(input, host.id, live));
  const oh = input.operatingHours?.get(host.id);
  const ohBadge = formatOperatingHoursBadge(oh);
  const scheduledOff = live === undefined && isScheduledOffNow(oh);
  return {
    ...baseLoad(input, host, series),
    ...(downloads === undefined ? {} : { downloads }),
    ...(deploy === undefined ? {} : { deploy }),
    ...(power === undefined ? {} : { power }),
    ...(ohBadge === null ? {} : { operatingHours: ohBadge }),
    ...(scheduledOff ? { scheduledOff: true } : {}),
    ...(host.id === "admin-droplet" ? { admin: adminView(input.adminJobs, input.now) } : {}),
  };
}

/** Use the same host naming convention as Git Ops, not the human-readable hardware role. */
export function isDellRunner(id: string): boolean {
  return id.startsWith("dell-");
}

export function runnerSummary(input: RunnerSummaryInput): RunnerSummaryView {
  const runnerHosts = input.hosts.filter(({ id }) => isDellRunner(id));
  const reported = runnerHosts.flatMap(({ id }) => {
    const jobs = fresh(input.runnerSamples.get(id)?.runnerJobs, input.now, STALE_AFTER.runnerJobsS);
    return jobs === undefined ? [] : [jobs.count];
  });
  const sum = reported.reduce((total, count) => total + count, 0);
  const total =
    reported.length === 0
      ? "Unavailable"
      : reported.length === runnerHosts.length
        ? String(sum)
        : `${String(sum)} (partial, ${String(reported.length)} of ${String(runnerHosts.length)} hosts)`;
  const fleetPower = fleetPowerSummary(input);
  return {
    total,
    fleet: input.slotBreakdown?.fleet,
    ...(fleetPower === undefined ? {} : { fleetPower }),
    loads: [
      ...input.hosts.map((host, index) => hostLoad(input, host, seriesSlot(index))),
      ...(input.slotBreakdown?.hosts ?? [])
        .filter((slots) => !input.hosts.some((host) => host.id === slots.host))
        .map((slots, index) => ({
          id: slots.host,
          label: slots.host,
          series: seriesSlot(input.hosts.length + index),
          hardware: undefined,
          ci: "Unavailable",
          detail: undefined,
          attestation: undefined,
          slots,
        })),
    ],
  };
}
