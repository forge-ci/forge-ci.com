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
  ["janitor_silent", "Janitor silent"],
]);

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
