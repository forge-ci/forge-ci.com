// What the runner summary on the Utilization tab shows, as plain values.
import type { AdminJobs, Attestation, HostInfo, HostSlots, Sample, SlotBreakdown } from "../../api";
import { celsius, duration, pct, rate, ratio } from "../../format";
import type { Hardware } from "../../hardware";
import type { DeployModeStatus } from "../../host-telemetry";
import type { NetworkDownloadsSummary } from "../../net-downloads";
import { formatDateTime, formatRelativeAge, fromUnixSeconds } from "../../time";
import { ONLINE_AFTER_S } from "../hosts/model";
import { deployPill, type PillView } from "../hosts/telemetry-model";

/** A runner's slot count is trusted for this long after it was reported. */
export const CAPACITY_AFTER_S = 5 * 60;
const RUNNER_JOBS_AFTER_S = 30;
const ATTESTATION_AFTER_S = 30;
/** Longer request lists end with "+N more in Attestations tab". */
export const MAX_LISTED_REQUESTS = 6;

export interface RunnerSummaryInput {
  readonly hosts: readonly HostInfo[];
  /** Hosts that run GitHub Actions jobs; the heading totals these. */
  readonly runnerHosts: readonly string[];
  /** Newest sample per runner host, including ones older than the chart window. */
  readonly runnerSamples: ReadonlyMap<string, Sample>;
  readonly slotBreakdown?: SlotBreakdown | undefined;
  readonly samples: ReadonlyMap<string, readonly Sample[]>;
  readonly hardware: ReadonlyMap<string, Hardware>;
  readonly deployModes: ReadonlyMap<string, DeployModeStatus>;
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
  readonly hardware: Hardware | undefined;
  readonly ci: string;
  readonly detail: string | undefined;
  readonly attestation: Attestation | undefined;
  readonly slots: HostSlots | undefined;
  /** Present for the admin droplet, which shows admin jobs instead of CI load. */
  readonly admin?: AdminView;
}

export interface RunnerSummaryView {
  /** The running-jobs total, "Unavailable", or a partial total. */
  readonly total: string;
  readonly fleet: SlotBreakdown["fleet"] | undefined;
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
  return attestation !== undefined && now - attestation.observedAt <= ATTESTATION_AFTER_S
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

/** "CPU 29% (busy 27% · iowait 2.3%) · Peak core 85% · 83.0 °C · Load 0.47 per CPU". */
function cpuDetail(live: Sample): string {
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
  return `CPU ${pct(live.cpu_pct)}${split}${peak}${temp} · Load ${ratio(live.load1 / live.cpu_count)} per CPU`;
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
  const slots = fresh(runner?.runnerCapacity, now, CAPACITY_AFTER_S)?.slots ?? null;
  const running = fresh(runner?.runnerJobs, now, RUNNER_JOBS_AFTER_S)?.count ?? null;
  const live = liveSample(input, host.id);
  const breakdown = input.slotBreakdown?.hosts.find((item) => item.host === host.id);
  return {
    id: host.id,
    label: host.label,
    series,
    hardware: input.hardware.get(host.id),
    ci: ciText(running, slots),
    detail: live === undefined ? undefined : cpuDetail(live),
    attestation: recentAttestation(runner ?? live, now),
    slots: breakdown,
  };
}

function hostLoad(input: RunnerSummaryInput, host: HostInfo, series: number): HostLoadView {
  const downloads = downloadsView(input.downloads(host.id));
  const deploy = deployView(input.deployModes.get(host.id));
  return {
    ...baseLoad(input, host, series),
    ...(downloads === undefined ? {} : { downloads }),
    ...(deploy === undefined ? {} : { deploy }),
    ...(host.id === "admin-droplet" ? { admin: adminView(input.adminJobs, input.now) } : {}),
  };
}

export function runnerSummary(input: RunnerSummaryInput): RunnerSummaryView {
  const reported = input.runnerHosts.flatMap((host) => {
    const jobs = fresh(input.runnerSamples.get(host)?.runnerJobs, input.now, RUNNER_JOBS_AFTER_S);
    return jobs === undefined ? [] : [jobs.count];
  });
  const sum = reported.reduce((total, count) => total + count, 0);
  const total =
    reported.length === 0
      ? "Unavailable"
      : reported.length === input.runnerHosts.length
        ? String(sum)
        : `${String(sum)} (partial, ${String(reported.length)} of ${String(input.runnerHosts.length)} hosts)`;
  return {
    total,
    fleet: input.slotBreakdown?.fleet,
    loads: [
      ...input.hosts.map((host, index) => hostLoad(input, host, index + 1)),
      ...(input.slotBreakdown?.hosts ?? [])
        .filter((slots) => !input.hosts.some((host) => host.id === slots.host))
        .map((slots, index) => ({
          id: slots.host,
          label: slots.host,
          series: input.hosts.length + index + 1,
          hardware: undefined,
          ci: "Unavailable",
          detail: undefined,
          attestation: undefined,
          slots,
        })),
    ],
  };
}
