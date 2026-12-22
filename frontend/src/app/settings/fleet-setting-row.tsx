// Individual DB-backed fleet setting row inside the Settings control pane (forge-ci.com#221).
import { useState, type ReactElement } from "react";

import { saveFleetSetting, type FleetSettingSpec } from "../../settings-api";
import { ACTION_BUTTON } from "../ui/dashboard";
import { SETTINGS_INPUT } from "./host-schedule-editor";

function SettingControl(props: {
  readonly spec: FleetSettingSpec;
  readonly rawValue: string;
  readonly boolValue: boolean;
  readonly disabled: boolean;
  readonly onRawChange: (v: string) => void;
  readonly onBoolChange: (v: boolean) => void;
}): ReactElement {
  const { spec, rawValue, boolValue, disabled, onRawChange, onBoolChange } = props;
  if (spec.value_type === "boolean") {
    return (
      <input
        type="checkbox"
        checked={boolValue}
        aria-label={spec.label}
        disabled={disabled}
        onChange={(e) => {
          onBoolChange(e.currentTarget.checked);
        }}
      />
    );
  }
  if (spec.choices !== null && spec.choices.length > 0) {
    return (
      <select
        className={SETTINGS_INPUT}
        aria-label={spec.label}
        value={rawValue}
        disabled={disabled}
        onChange={(e) => {
          onRawChange(e.currentTarget.value);
        }}
      >
        {spec.choices.map((c) => (
          <option key={String(c)} value={String(c)}>
            {String(c)}
          </option>
        ))}
      </select>
    );
  }
  return (
    <input
      type={spec.value_type === "integer" ? "number" : "text"}
      className={`${SETTINGS_INPUT} w-[130px]`}
      aria-label={spec.label}
      min={spec.min ?? undefined}
      max={spec.max ?? undefined}
      value={rawValue}
      disabled={disabled}
      onChange={(e) => {
        onRawChange(e.currentTarget.value);
      }}
    />
  );
}

function parseSettingValue(spec: FleetSettingSpec, raw: string, flag: boolean): unknown {
  if (spec.value_type === "boolean") return flag;
  if (spec.value_type === "integer") return Number.parseInt(raw, 10);
  return raw;
}

export function FleetSettingRow(props: {
  readonly spec: FleetSettingSpec;
  readonly currentValue: unknown;
  readonly canWrite: boolean;
  readonly onSaved: () => Promise<void>;
}): ReactElement {
  const { spec, currentValue, canWrite, onSaved } = props;
  const initial = currentValue ?? spec.default_value;
  const [rawValue, setRawValue] = useState<string>(() => String(initial));
  const [boolValue, setBoolValue] = useState<boolean>(() => Boolean(initial));
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const handleSave = async (): Promise<void> => {
    const trimmed = reason.trim();
    if (trimmed === "") {
      setMessage("Audit reason required.");
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      await saveFleetSetting(spec.key, parseSettingValue(spec, rawValue, boolValue), trimmed);
      setReason("");
      setMessage("Saved.");
      await onSaved();
    } catch (exc: unknown) {
      setMessage(exc instanceof Error ? exc.message : "Failed to save.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line py-2 text-[13px]">
      <div className="min-w-[240px] flex-1">
        <div className="font-medium text-ink">{spec.label}</div>
        <div className="text-[12px] text-ink-secondary">{spec.description}</div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <SettingControl
          spec={spec}
          rawValue={rawValue}
          boolValue={boolValue}
          disabled={!canWrite || saving}
          onRawChange={setRawValue}
          onBoolChange={setBoolValue}
        />
        {canWrite && (
          <>
            <input
              type="text"
              className={`${SETTINGS_INPUT} w-[160px]`}
              placeholder="Reason"
              aria-label={`Reason for ${spec.key}`}
              value={reason}
              disabled={saving}
              onChange={(e) => {
                setReason(e.currentTarget.value);
              }}
            />
            <button
              type="button"
              className={ACTION_BUTTON}
              disabled={saving}
              onClick={() => void handleSave()}
            >
              Save
            </button>
          </>
        )}
        {message !== null && <span className="text-[12px] text-ink-secondary">{message}</span>}
      </div>
    </div>
  );
}
