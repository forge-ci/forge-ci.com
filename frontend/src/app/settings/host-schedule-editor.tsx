// Per-host Operating Hours editor inside the Settings control pane (forge-ci.com#221).
import { useState, type ReactElement } from "react";

import {
  formatOperatingHoursBadge,
  isNon24x7,
  parseWakeMode,
  type ScheduleMode,
  type WakeMode,
} from "../../operating-hours";
import {
  saveOperatingHours,
  type OperatingHoursRecord,
  type OperatingHoursUpdatePayload,
} from "../../settings-api";
import { ACTION_BUTTON, PILL } from "../ui/dashboard";

const DAYS: readonly (readonly [label: string, bit: number])[] = [
  ["Mon", 1],
  ["Tue", 2],
  ["Wed", 4],
  ["Thu", 8],
  ["Fri", 16],
  ["Sat", 32],
  ["Sun", 64],
];

const TIMEZONES: readonly string[] = [
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "UTC",
];

export const SETTINGS_INPUT =
  "rounded border border-line bg-page px-2 py-1 text-[13px] text-ink focus-visible:outline-2 focus-visible:outline-series-1";

interface HostDraft {
  readonly mode: ScheduleMode;
  readonly timezone: string;
  readonly days_mask: number;
  readonly drain_start_local: string;
  readonly force_kill_local: string;
  readonly resume_local: string;
  readonly poweroff_on_drain: boolean;
  readonly wake_mode: WakeMode;
  readonly alarm_on_missed_wake: boolean;
  readonly reason: string;
}

function draftFromRecord(rec: OperatingHoursRecord): HostDraft {
  const defaultTz =
    rec.timezone === "UTC" && rec.mode === "always_on" ? "America/Los_Angeles" : rec.timezone;
  return {
    mode: rec.mode,
    timezone: defaultTz,
    days_mask: rec.days_mask || 127,
    drain_start_local: rec.drain_start_local ?? "22:00",
    force_kill_local: rec.force_kill_local ?? "23:30",
    resume_local: rec.resume_local ?? "08:00",
    poweroff_on_drain: rec.poweroff_on_drain,
    wake_mode: rec.wake_mode,
    alarm_on_missed_wake: rec.alarm_on_missed_wake,
    reason: "",
  };
}

function TimeField(props: {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (v: string) => void;
}): ReactElement {
  return (
    <label className="flex flex-col gap-0.5 text-[12px] text-ink-secondary">
      <span>{props.label}</span>
      <input
        type="time"
        className={SETTINGS_INPUT}
        value={props.value}
        disabled={props.disabled}
        onChange={(e) => {
          props.onChange(e.currentTarget.value);
        }}
      />
    </label>
  );
}

function ScheduleFields(props: {
  readonly draft: HostDraft;
  readonly disabled: boolean;
  readonly onChange: (patch: Partial<HostDraft>) => void;
}): ReactElement {
  const { draft, disabled, onChange } = props;
  return (
    <div className="grid gap-2 rounded border border-line bg-surface p-2.5">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex flex-col gap-0.5 text-[12px] text-ink-secondary">
          <span>Timezone</span>
          <select
            className={SETTINGS_INPUT}
            value={draft.timezone}
            disabled={disabled}
            onChange={(e) => {
              onChange({ timezone: e.currentTarget.value });
            }}
          >
            {TIMEZONES.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
          </select>
        </label>
        <TimeField
          label="Drain start"
          value={draft.drain_start_local}
          disabled={disabled}
          onChange={(drain_start_local) => {
            onChange({ drain_start_local });
          }}
        />
        <TimeField
          label="Force-kill & off"
          value={draft.force_kill_local}
          disabled={disabled}
          onChange={(force_kill_local) => {
            onChange({ force_kill_local });
          }}
        />
        <TimeField
          label="Expected resume"
          value={draft.resume_local}
          disabled={disabled}
          onChange={(resume_local) => {
            onChange({ resume_local });
          }}
        />
        <label className="flex flex-col gap-0.5 text-[12px] text-ink-secondary">
          <span>Wake mode</span>
          <select
            className={SETTINGS_INPUT}
            value={draft.wake_mode}
            disabled={disabled}
            onChange={(e) => {
              onChange({ wake_mode: parseWakeMode(e.currentTarget.value) });
            }}
          >
            <option value="manual">Manual power button</option>
            <option value="rtc">Linux RTC wakealarm</option>
            <option value="idrac">iDRAC Redfish</option>
          </select>
        </label>
      </div>
      <ScheduleFlags draft={draft} disabled={disabled} onChange={onChange} />
    </div>
  );
}

function ScheduleFlags(props: {
  readonly draft: HostDraft;
  readonly disabled: boolean;
  readonly onChange: (patch: Partial<HostDraft>) => void;
}): ReactElement {
  const { draft, disabled, onChange } = props;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 text-[12px]">
        <span className="text-ink-secondary">Days:</span>
        {DAYS.map(([label, bit]) => {
          const checked = (draft.days_mask & bit) !== 0;
          return (
            <label key={label} className="inline-flex items-center gap-1">
              <input
                type="checkbox"
                checked={checked}
                disabled={disabled}
                onChange={() => {
                  const next = checked ? draft.days_mask & ~bit : draft.days_mask | bit;
                  onChange({ days_mask: next === 0 ? bit : next });
                }}
              />
              <span>{label}</span>
            </label>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-4 text-[12px]">
        <label className="inline-flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={draft.poweroff_on_drain}
            disabled={disabled}
            onChange={(e) => {
              onChange({ poweroff_on_drain: e.currentTarget.checked });
            }}
          />
          <span>Auto poweroff (ACPI S5) once drained</span>
        </label>
        <label className="inline-flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={draft.alarm_on_missed_wake}
            disabled={disabled}
            onChange={(e) => {
              onChange({ alarm_on_missed_wake: e.currentTarget.checked });
            }}
          />
          <span>Alert if host misses expected resume time</span>
        </label>
      </div>
    </>
  );
}

function SaveBar(props: {
  readonly host: string;
  readonly scheduled: boolean;
  readonly reason: string;
  readonly saving: boolean;
  readonly onReasonChange: (v: string) => void;
  readonly onSave: (overrideMs: number | null) => void;
}): ReactElement {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input
        type="text"
        className={`${SETTINGS_INPUT} min-w-[220px] flex-1`}
        placeholder="Audit reason (required)"
        aria-label={`Audit reason for ${props.host}`}
        value={props.reason}
        disabled={props.saving}
        onChange={(e) => {
          props.onReasonChange(e.currentTarget.value);
        }}
      />
      <button
        type="button"
        className={ACTION_BUTTON}
        disabled={props.saving}
        onClick={() => {
          props.onSave(null);
        }}
      >
        {props.saving ? "Saving…" : "Save schedule"}
      </button>
      {props.scheduled && (
        <button
          type="button"
          className={ACTION_BUTTON}
          disabled={props.saving}
          onClick={() => {
            props.onSave(Date.now() + 12 * 3600 * 1000);
          }}
        >
          Keep awake tonight
        </button>
      )}
    </div>
  );
}

function HostHeader({ record }: { readonly record: OperatingHoursRecord }): ReactElement {
  const badge = formatOperatingHoursBadge(record);
  return (
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="text-[14px] font-semibold text-ink">{record.host}</strong>
        <span className={PILL} data-ui="schedule-state">
          {record.evaluation.state.replaceAll("_", " ")}
        </span>
        {isNon24x7(record) && badge !== null && (
          <span className="text-[12px] text-ink-secondary" data-ui="operating-hours">
            {badge}
          </span>
        )}
      </div>
      <span className="text-[12px] text-ink-muted">
        {record.revision > 0 ? `rev ${String(record.revision)}` : "default 24/7"}
      </span>
    </div>
  );
}

function ModeRadios(props: {
  readonly host: string;
  readonly mode: ScheduleMode;
  readonly disabled: boolean;
  readonly onChange: (mode: ScheduleMode) => void;
}): ReactElement {
  return (
    <div className="flex flex-wrap items-center gap-3">
      {(
        [
          ["always_on", "24/7 Always On"],
          ["scheduled", "Scheduled Quiet Hours"],
        ] as const
      ).map(([mode, label]) => (
        <label key={mode} className="inline-flex items-center gap-1.5">
          <input
            type="radio"
            name={`mode-${props.host}`}
            checked={props.mode === mode}
            disabled={props.disabled}
            onChange={() => {
              props.onChange(mode);
            }}
          />
          <span>{label}</span>
        </label>
      ))}
    </div>
  );
}

function buildUpdatePayload(
  draft: HostDraft,
  reason: string,
  overrideUntilMs: number | null,
): OperatingHoursUpdatePayload {
  return {
    mode: draft.mode,
    timezone: draft.timezone,
    days_mask: draft.days_mask,
    ...(draft.mode === "scheduled"
      ? {
          drain_start_local: draft.drain_start_local,
          force_kill_local: draft.force_kill_local,
          resume_local: draft.resume_local || null,
        }
      : {}),
    poweroff_on_drain: draft.poweroff_on_drain,
    wake_mode: draft.wake_mode,
    alarm_on_missed_wake: draft.alarm_on_missed_wake,
    ...(overrideUntilMs === null ? {} : { override_until_ms: overrideUntilMs }),
    reason,
  };
}

export function HostOperatingHoursEditor(props: {
  readonly record: OperatingHoursRecord;
  readonly canWrite: boolean;
  readonly onSaved: () => Promise<void>;
}): ReactElement {
  const { record, canWrite, onSaved } = props;
  const [draft, setDraft] = useState<HostDraft>(() => draftFromRecord(record));
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const patchDraft = (patch: Partial<HostDraft>): void => {
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const submit = async (overrideUntilMs: number | null): Promise<void> => {
    const reason =
      draft.reason.trim() ||
      (overrideUntilMs !== null ? "Temporary keep-awake override for tonight" : "");
    if (reason === "") {
      setError("Please enter an audit reason before saving.");
      return;
    }
    setSaving(true);
    setError(null);
    setFeedback(null);
    try {
      await saveOperatingHours(record.host, buildUpdatePayload(draft, reason, overrideUntilMs));
      setFeedback("Saved.");
      await onSaved();
    } catch (exc: unknown) {
      setError(exc instanceof Error ? exc.message : "Failed to save operating hours.");
    } finally {
      setSaving(false);
    }
  };

  const disabled = !canWrite || saving;
  return (
    <div className="rounded-lg border border-line bg-page p-3" data-settings-host={record.host}>
      <HostHeader record={record} />
      <div className="grid gap-2.5 text-[13px]">
        <ModeRadios
          host={record.host}
          mode={draft.mode}
          disabled={disabled}
          onChange={(mode) => {
            patchDraft({ mode });
          }}
        />
        {draft.mode === "scheduled" && (
          <ScheduleFields draft={draft} disabled={disabled} onChange={patchDraft} />
        )}
        {canWrite && (
          <SaveBar
            host={record.host}
            scheduled={record.mode === "scheduled"}
            reason={draft.reason}
            saving={saving}
            onReasonChange={(reason) => {
              patchDraft({ reason });
            }}
            onSave={(ms) => {
              void submit(ms);
            }}
          />
        )}
        {feedback !== null && <p className="m-0 text-[12px] text-good-ink">{feedback}</p>}
        {error !== null && <p className="m-0 text-[12px] text-bad-ink">{error}</p>}
      </div>
    </div>
  );
}
