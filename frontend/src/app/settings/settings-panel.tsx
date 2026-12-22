// Settings control pane: DB-backed Host Operating Hours, Fleet Settings, and Audit Log (forge-ci.com#221).
import { useCallback, useEffect, useState, type ReactElement } from "react";

import {
  fetchSettings,
  fetchSettingsAudit,
  type SettingsAuditEntry,
  type SettingsSnapshot,
} from "../../settings-api";
import { formatDateTime, fromUnixSeconds } from "../../time";
import { ACTION_BUTTON, ACTION_LINK, CARD, CARD_HEAD, H2 } from "../ui/dashboard";
import { FleetSettingRow } from "./fleet-setting-row";
import { HostOperatingHoursEditor } from "./host-schedule-editor";

function AuditSection({ audit }: { readonly audit: readonly SettingsAuditEntry[] }): ReactElement {
  return (
    <section className={CARD}>
      <div className={CARD_HEAD}>
        <h2 className={H2}>Settings Audit Log</h2>
      </div>
      {audit.length === 0 ? (
        <p className="mt-2 mb-0 text-[13px] text-ink-secondary">
          No settings changes recorded yet.
        </p>
      ) : (
        <div className="mt-2 overflow-x-auto">
          <table className="w-full border-collapse text-left text-[12px]">
            <thead>
              <tr className="border-b border-line text-ink-secondary">
                <th className="px-2 py-1">Time</th>
                <th className="px-2 py-1">Actor</th>
                <th className="px-2 py-1">Target</th>
                <th className="px-2 py-1">Reason</th>
              </tr>
            </thead>
            <tbody>
              {audit.map((entry) => (
                <tr key={entry.id} className="border-b border-grid">
                  <td className="px-2 py-1 whitespace-nowrap">
                    {formatDateTime(fromUnixSeconds(entry.created_ms / 1000))}
                  </td>
                  <td className="px-2 py-1">{entry.actor}</td>
                  <td className="px-2 py-1 font-mono">{`${entry.scope}:${entry.target}`}</td>
                  <td className="px-2 py-1">{entry.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function OperatingHoursSection(props: {
  readonly snapshot: SettingsSnapshot;
  readonly onReload: () => Promise<void>;
}): ReactElement {
  const { snapshot, onReload } = props;
  return (
    <section className={CARD}>
      <div className={CARD_HEAD}>
        <h2 className={H2}>Host Operating Hours</h2>
        <div className="flex items-center gap-2">
          <a className={ACTION_LINK} href="/v2/operator">
            Operator Console (Policy PRs &amp; Routing)
          </a>
          <button
            type="button"
            className={ACTION_BUTTON}
            onClick={() => {
              void onReload();
            }}
          >
            Refresh
          </button>
        </div>
      </div>
      <p className="mt-1 mb-3 text-[13px] text-ink-secondary">
        24/7 Always On is the normal fleet default and is hidden from dashboard cards. Configure
        Scheduled Quiet Hours for hosts that drain, force-kill hung jobs, and power down nightly.
      </p>
      {!snapshot.can_write && (
        <p className="mt-0 mb-3 text-[12px] text-ink-muted">
          Read-only view: sign in as a configured Forge CI operator to modify settings.
        </p>
      )}
      <div className="grid gap-3">
        {snapshot.hosts.map((host) => {
          const rec = snapshot.operating_hours[host];
          if (rec === undefined) return null;
          return (
            <HostOperatingHoursEditor
              key={`${host}:${String(rec.revision)}`}
              record={rec}
              canWrite={snapshot.can_write}
              onSaved={onReload}
            />
          );
        })}
      </div>
    </section>
  );
}

function FleetSettingsSection(props: {
  readonly snapshot: SettingsSnapshot;
  readonly onReload: () => Promise<void>;
}): ReactElement | null {
  const { snapshot, onReload } = props;
  if (snapshot.schema_specs.length === 0) return null;
  return (
    <section className={CARD}>
      <div className={CARD_HEAD}>
        <h2 className={H2}>Fleet &amp; Dashboard Settings</h2>
      </div>
      <p className="mt-1 mb-2 text-[13px] text-ink-secondary">
        DB-backed non-secret runtime thresholds and routing controls stored in Signal.
      </p>
      <div>
        {snapshot.schema_specs.map((spec) => (
          <FleetSettingRow
            key={`${spec.key}:${String(snapshot.fleet_settings[spec.key]?.revision ?? 0)}`}
            spec={spec}
            currentValue={snapshot.fleet_settings[spec.key]?.value}
            canWrite={snapshot.can_write}
            onSaved={onReload}
          />
        ))}
      </div>
    </section>
  );
}

export function SettingsPanel(): ReactElement {
  const [snapshot, setSnapshot] = useState<SettingsSnapshot | null>(null);
  const [audit, setAudit] = useState<readonly SettingsAuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    try {
      const [settingsData, auditData] = await Promise.all([
        fetchSettings(),
        fetchSettingsAudit(50).catch(() => [] as readonly SettingsAuditEntry[]),
      ]);
      setSnapshot(settingsData);
      setAudit(auditData);
      setError(null);
    } catch (exc: unknown) {
      setError(exc instanceof Error ? exc.message : "Failed to load settings.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const run = async (): Promise<void> => {
      try {
        const [settingsData, auditData] = await Promise.all([
          fetchSettings(controller.signal),
          fetchSettingsAudit(50).catch(() => [] as readonly SettingsAuditEntry[]),
        ]);
        if (controller.signal.aborted) return;
        setSnapshot(settingsData);
        setAudit(auditData);
        setError(null);
      } catch (exc: unknown) {
        if (controller.signal.aborted) return;
        setError(exc instanceof Error ? exc.message : "Failed to load settings.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void run();
    return (): void => {
      controller.abort();
    };
  }, []);

  if (loading && snapshot === null) {
    return (
      <section className={CARD} data-ui="settings-panel">
        <p className="m-0 text-ink-secondary">Loading fleet settings…</p>
      </section>
    );
  }
  if (error !== null && snapshot === null) {
    return (
      <section className={CARD} data-ui="settings-panel">
        <p className="m-0 text-bad-ink">{error}</p>
        <button type="button" className={`${ACTION_BUTTON} mt-2`} onClick={() => void reload()}>
          Retry
        </button>
      </section>
    );
  }
  if (snapshot === null) return <section className={CARD} data-ui="settings-panel" />;

  return (
    <div className="grid gap-4" data-ui="settings-panel">
      <OperatingHoursSection snapshot={snapshot} onReload={reload} />
      <FleetSettingsSection snapshot={snapshot} onReload={reload} />
      <AuditSection audit={audit} />
    </div>
  );
}
