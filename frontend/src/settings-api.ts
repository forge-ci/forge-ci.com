// Typed client for the DB-backed Settings control pane APIs (forge-ci.com#221).
import * as v from "valibot";

import { fetchValidatedJson, readErrorDetail, readResponseJsonValidated } from "./api-validate";
import { fetchWithTimeout } from "./async-runtime";
import { HostOperatingHoursSchema, type ScheduleMode, type WakeMode } from "./operating-hours";

const OperatingHoursRecordSchema = v.object({
  ...HostOperatingHoursSchema.entries,
  host: v.string(),
  updated_by: v.optional(v.nullable(v.string()), null),
  updated_at_ms: v.optional(v.nullable(v.number()), null),
  reason: v.optional(v.nullable(v.string()), null),
});

const FleetSettingSpecSchema = v.object({
  key: v.string(),
  category: v.string(),
  label: v.string(),
  description: v.string(),
  value_type: v.string(),
  default_value: v.unknown(),
  min: v.optional(v.nullable(v.number()), null),
  max: v.optional(v.nullable(v.number()), null),
  choices: v.optional(v.nullable(v.array(v.unknown())), null),
});

const FleetSettingEntrySchema = v.object({
  key: v.string(),
  value: v.unknown(),
  revision: v.number(),
  updated_by: v.string(),
  updated_at_ms: v.number(),
  reason: v.string(),
});

const SettingsAuditEntrySchema = v.object({
  id: v.number(),
  scope: v.picklist(["operating_hours", "fleet_setting"]),
  target: v.string(),
  before: v.optional(v.unknown()),
  after: v.unknown(),
  actor: v.string(),
  reason: v.string(),
  created_ms: v.number(),
});

const SettingsSnapshotSchema = v.object({
  generated_at_ms: v.number(),
  can_write: v.boolean(),
  hosts: v.array(v.string()),
  operating_hours: v.record(v.string(), OperatingHoursRecordSchema),
  fleet_settings: v.record(v.string(), FleetSettingEntrySchema),
  schema_specs: v.optional(v.array(FleetSettingSpecSchema), []),
});

export type OperatingHoursRecord = v.InferOutput<typeof OperatingHoursRecordSchema>;
export type FleetSettingSpec = v.InferOutput<typeof FleetSettingSpecSchema>;
export type FleetSettingEntry = v.InferOutput<typeof FleetSettingEntrySchema>;
export type SettingsAuditEntry = v.InferOutput<typeof SettingsAuditEntrySchema>;
export type SettingsSnapshot = v.InferOutput<typeof SettingsSnapshotSchema>;

export interface OperatingHoursUpdatePayload {
  readonly mode: ScheduleMode;
  readonly timezone: string;
  readonly days_mask: number;
  readonly drain_start_local?: string | null;
  readonly force_kill_local?: string | null;
  readonly resume_local?: string | null;
  readonly poweroff_on_drain: boolean;
  readonly wake_mode: WakeMode;
  readonly alarm_on_missed_wake: boolean;
  readonly override_until_ms?: number | null;
  readonly reason: string;
}

export async function fetchSettings(signal?: AbortSignal): Promise<SettingsSnapshot> {
  return fetchValidatedJson(
    "/api/settings",
    SettingsSnapshotSchema,
    {
      headers: { Accept: "application/json" },
      ...(signal === undefined ? {} : { signal }),
    },
    "settings",
  );
}

export async function saveOperatingHours(
  host: string,
  payload: OperatingHoursUpdatePayload,
): Promise<OperatingHoursRecord> {
  const resp = await fetchWithTimeout(`/api/settings/operating-hours/${encodeURIComponent(host)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) {
    const detail = await readErrorDetail(resp);
    throw new Error(`HTTP ${String(resp.status)}${detail === null ? "" : `: ${detail}`}`);
  }
  return readResponseJsonValidated(resp, OperatingHoursRecordSchema, "operating-hours");
}

export async function saveFleetSetting(
  key: string,
  value: unknown,
  reason: string,
): Promise<FleetSettingEntry> {
  const resp = await fetchWithTimeout(`/api/settings/fleet/${encodeURIComponent(key)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ value, reason }),
  });
  if (!resp.ok) {
    const detail = await readErrorDetail(resp);
    throw new Error(`HTTP ${String(resp.status)}${detail === null ? "" : `: ${detail}`}`);
  }
  return readResponseJsonValidated(resp, FleetSettingEntrySchema, "fleet-setting");
}

export async function fetchSettingsAudit(limit = 50): Promise<readonly SettingsAuditEntry[]> {
  return fetchValidatedJson(
    `/api/settings/audit?limit=${String(limit)}`,
    v.array(SettingsAuditEntrySchema),
    { headers: { Accept: "application/json" } },
    "settings-audit",
  );
}
