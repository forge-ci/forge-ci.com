// Host janitor warnings (`/api/janitor`) and how they read. `null` is "unknown" everywhere:
// it is never shown as 0 and never as "fine".
import * as v from "valibot";

import type { components } from "../../generated/api-types";
import { toWireIsoUtc } from "../../time";

type Schemas = components["schemas"];
export type JanitorSummary = Schemas["JanitorSummary"];

const num = v.nullable(v.number());
const text = v.nullable(v.string());
const extra = v.record(v.string(), v.string());

const condition = v.object({
  kind: v.string(),
  id: v.string(),
  owner: text,
  state: text,
  since: num,
  last_change_at: num,
  created_at: num,
  last_used_at: num,
  size_bytes: num,
  action: text,
  result: text,
  directive_id: text,
  extra,
  status: v.picklist(["open", "healed", "ended"]),
  closed_at: num,
  current: v.boolean(),
});

const exception = v.object({
  id: text,
  scope: text,
  reason: text,
  ends_at: num,
  extensions: num,
});

const host = v.object({
  host: v.string(),
  label: v.string(),
  status: v.picklist(["reporting", "silent", "off", "unknown"]),
  last_pass_at: num,
  last_contact_at: num,
  conditions_known: v.boolean(),
  omitted_conditions: v.number(),
  exceptions: v.nullable(v.array(exception)),
  extra,
  conditions: v.array(condition),
});

export const janitorSchema = v.object({
  now: v.number(),
  open_conditions: v.number(),
  hosts: v.array(host),
});

export type JanitorHost = JanitorSummary["hosts"][number];
export type JanitorCondition = JanitorHost["conditions"][number];
export type JanitorException = NonNullable<JanitorHost["exceptions"]>[number];

const KINDS: ReadonlyMap<string, string> = new Map([
  ["ownerless_layer", "RAM layer without an owner"],
  ["untouched_cache", "Cache nobody uses"],
  ["swap_on_hard_disk", "Swap on a hard disk"],
  ["ssd_stuck_full", "SSD stays too full"],
  ["stray_process", "Stray process reading the disk"],
  ["build_without_ram_layer", "Build without a RAM layer"],
  ["open_handles_near_limit", "Process near its open-file limit"],
  ["open_handles_growing", "Process keeps opening handles"],
  ["open_handles_host_high", "Far more open handles than usual"],
  ["janitor_silent", "Janitor silent"],
]);

/** Names for the fields a host adds to a condition or to its report. Others show as sent. */
const EXTRA_NAMES: ReadonlyMap<string, string> = new Map([
  ["severity", "Severity"],
  ["process", "Process"],
  ["pid", "Process id"],
  ["handles", "Open handles"],
  ["soft_limit", "Limit of the process"],
  ["percent", "Percent of the limit"],
  ["growth", "Added in the window"],
  ["growth_minutes", "Window in minutes"],
  ["usual_handles", "Usual busy level"],
  ["host_open_handles", "Open handles on the host"],
  ["processes_read", "Processes checked"],
  ["processes_unreadable", "Processes that could not be read"],
]);

/** Parts of a report that say how the pass went, not what it found. */
const PASS_DETAILS: ReadonlySet<string> = new Set(["checks", "pass_ms", "processes_vanished"]);

export function extraText(key: string): string {
  return EXTRA_NAMES.get(key) ?? key;
}

export function hostFacts(extras: JanitorHost["extra"]): [string, string][] {
  return Object.entries(extras)
    .filter(([key]) => !PASS_DETAILS.has(key))
    .map(([key, value]) => [extraText(key), value]);
}

/** A process has no size, last use or repair, so "unknown" would be noise there. */
export function isAboutHandles(kind: string): boolean {
  return kind.startsWith("open_handles_");
}

export function kindText(kind: string): string {
  return KINDS.get(kind) ?? `other: ${kind}`;
}

export const HOST_STATUS: Readonly<Record<JanitorHost["status"], string>> = {
  reporting: "Janitor reporting",
  silent: "Janitor silent",
  off: "Off (planned)",
  unknown: "Unknown",
};

const DAY_S = 86_400;

export function duration(seconds: number): string {
  const minutes = Math.max(0, Math.floor(seconds / 60));
  if (minutes < 60) return `${String(minutes)} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${String(hours)} h`;
  return `${String(Math.floor(hours / 24))} days`;
}

/** How long before `now`, or "unknown". */
export function ago(epoch: number | null, now: number): string {
  return epoch === null ? "unknown" : `${duration(now - epoch)} ago`;
}

export function at(epoch: number | null): string {
  if (epoch === null) return "unknown";
  return `${toWireIsoUtc(epoch * 1000)
    .slice(0, 16)
    .replace("T", " ")} UTC`;
}

export function daysLeft(endsAt: number | null, now: number): string {
  if (endsAt === null) return "end unknown";
  if (endsAt <= now) return "expired";
  const days = Math.ceil((endsAt - now) / DAY_S);
  return days === 1 ? "1 day left" : `${String(days)} days left`;
}
