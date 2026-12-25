// The RAM write layer summary (`/api/ram-layer`, forge-ci.com#247) and how it reads.
// `null` is "unknown" everywhere and is never shown as 0.
import * as v from "valibot";

import { bytes } from "../../format";
import type { components } from "../../generated/api-types";
import { toWireIsoUtc } from "../../time";

type Schemas = components["schemas"];
export type RamLayerSummary = Schemas["RamLayerSummary"];

const num = v.nullable(v.number());
const text = v.nullable(v.string());
const state = v.nullable(v.picklist(["in_ram", "near_full", "spilling", "bypassed"]));
const target = v.nullable(v.picklist(["none", "swap", "ssd", "hdd"]));

const layer = v.object({
  state,
  bypass_reason: text,
  granted_bytes: num,
  used_bytes: num,
  peak_bytes: num,
  spilled_bytes: num,
  spill_target: target,
});

const job = v.object({
  host: v.string(),
  current: v.boolean(),
  key: v.string(),
  job_id: num,
  repo: text,
  run_id: num,
  attempt: num,
  job_name: text,
  runner: text,
  started_at: num,
  ended_at: num,
  total: layer,
  build: v.nullable(layer),
  home: v.nullable(layer),
  repo_cache: v.nullable(layer),
  ram_had_room: v.nullable(v.boolean()),
  first_spill_at: num,
  ssd_written_bytes: num,
  hdd_written_bytes: num,
});

const host = v.object({
  host: v.string(),
  label: v.string(),
  reporting: v.boolean(),
  observed_at: num,
  counts: v.nullable(
    v.object({
      in_ram: v.number(),
      near_full: v.number(),
      spilling: v.number(),
      bypassed: v.number(),
      unknown: v.number(),
    }),
  ),
  bypassed_jobs_today: num,
  bypassed_with_room_jobs_today: num,
  builds_waiting_for_ram: num,
  ssd_written_today_bytes: num,
  ssd_life_used_pct: num,
  omitted_jobs: v.number(),
  days: v.array(
    v.object({ day_started_at: v.number(), ssd_written_bytes: num, ssd_life_used_pct: num }),
  ),
});

export const ramLayerSchema: v.GenericSchema<unknown, RamLayerSummary> = v.object({
  now: v.number(),
  hosts: v.array(host),
  jobs: v.array(job),
  repos: v.array(
    v.object({
      repo: v.string(),
      jobs: v.number(),
      typical_peak_bytes: num,
      spilled_jobs: v.number(),
      spill_known_jobs: v.number(),
    }),
  ),
  alerts: v.array(
    v.object({
      kind: v.picklist(["skipped_with_room", "spilling", "hdd_spill"]),
      host: v.string(),
      jobs: v.number(),
      since: num,
    }),
  ),
});

export type RamJob = RamLayerSummary["jobs"][number];
export type RamHost = RamLayerSummary["hosts"][number];
export type RamAlert = RamLayerSummary["alerts"][number];
export type RamPart = RamJob["total"];
export type StateKey = NonNullable<RamPart["state"]> | "unknown";

export const STATE_LABELS: Readonly<Record<StateKey, string>> = {
  in_ram: "In RAM",
  near_full: "Nearly full",
  spilling: "Spilling over",
  bypassed: "Not using RAM",
  unknown: "Unknown",
};

// The producer's closed list. A newer host may send more.
const REASONS: ReadonlyMap<string, string> = new Map([
  ["no-ram-tier", "the lane has no RAM layer"],
  ["no-admission", "launched without admission"],
  ["placer-bound", "the mount failed"],
]);

function reasonText(reason: string | null): string {
  if (reason === null) return "unknown";
  return REASONS.get(reason) ?? `other: ${reason}`;
}

const TARGETS: Readonly<Record<NonNullable<RamPart["spill_target"]>, string>> = {
  none: "nowhere",
  swap: "swap",
  ssd: "the SSD",
  hdd: "a hard disk",
};

export function size(value: number | null): string {
  return value === null ? "unknown" : bytes(value);
}

export function usedOfGranted(part: RamPart): string {
  if (part.used_bytes === null && part.granted_bytes === null) return "unknown";
  return `${size(part.used_bytes)} of ${size(part.granted_bytes)}`;
}

/** What the state says beyond its name: where it spills to, or why there is no layer. */
export function stateDetail(part: RamPart): string | null {
  if (part.state === "bypassed") {
    return `Reason: ${reasonText(part.bypass_reason)}`;
  }
  if (part.spilled_bytes === null) return "Spilled: unknown";
  if (part.spilled_bytes === 0) return null;
  const where = part.spill_target === null ? "an unknown place" : TARGETS[part.spill_target];
  return `${bytes(part.spilled_bytes)} spilled to ${where}`;
}

export function alertText(alert: RamAlert, label: string): string {
  const jobs = `${String(alert.jobs)} ${alert.jobs === 1 ? "job" : "jobs"}`;
  switch (alert.kind) {
    case "skipped_with_room":
      return `${label}: ${jobs} skipped the RAM layer while RAM had room.`;
    case "spilling":
      return `${label}: spilling over for more than 5 minutes (${jobs} now).`;
    case "hdd_spill":
      return `${label}: ${jobs} spilled to a hard disk.`;
  }
}

/** The calendar day a host's counters belong to, in UTC. */
export function day(startedAt: number): string {
  return toWireIsoUtc(startedAt * 1000).slice(0, 10);
}
