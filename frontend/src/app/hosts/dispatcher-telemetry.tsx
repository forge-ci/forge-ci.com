// Host card section: dispatcher lane-report telemetry (holds, materialize progress,
// live drift, revision/policy/knob hashes, and XFS/btrfs project quotas — gh-runner#752).
import type { ReactElement } from "react";

import { binaryBytes, pct } from "../../format";
import type {
  DispatcherTelemetry,
  LiveDriftSummary,
  MaterializeBaseStatus,
  MaterializeState,
  ProjectQuotaStatus,
} from "../../host-telemetry";
import { formatRelativeAge } from "../../time";
import { CODE } from "../ui/dashboard";
import type { PillView } from "./telemetry-model";
import { TelemetryPill } from "./telemetry-pill";
import { AGE, alertClass, HEAD, SECTION, Tag, TITLE, TITLE_GROUP } from "./telemetry-ui";

function shortHash(value: string): string {
  const clean = value.startsWith("sha256:") ? value.slice("sha256:".length) : value;
  return clean.slice(0, 12);
}

const MATERIALIZE_PILLS: Readonly<Record<MaterializeState, PillView>> = {
  running: { tone: "active", icon: "◐", label: "Running" },
  ready: { tone: "ok", icon: "●", label: "Ready" },
  failed: { tone: "error", icon: "✖", label: "Failed" },
};

function overallPill(telemetry: DispatcherTelemetry): PillView {
  const hasFailedMat = telemetry.materialize.some((m) => m.state === "failed");
  const drift = telemetry.live_drift?.counts;
  const hasDrift =
    drift !== undefined &&
    (drift.not_applied > 0 || drift.unmanaged > 0 || drift.pending_reboot > 0);
  if (hasFailedMat || hasDrift) {
    return { tone: "error", icon: "✖", label: "Attention" };
  }
  const hasHolds =
    telemetry.host_hold_reason !== null ||
    telemetry.holds.length > 0 ||
    Object.keys(telemetry.lane_hold_reasons).length > 0;
  const hasRunningMat = telemetry.materialize.some((m) => m.state === "running");
  if (hasHolds || hasRunningMat) {
    return { tone: "warn", icon: "▲", label: hasHolds ? "Held" : "Materializing" };
  }
  return { tone: "ok", icon: "●", label: "Nominal" };
}

function VersionsMeta({
  telemetry,
}: {
  readonly telemetry: DispatcherTelemetry;
}): ReactElement | null {
  const items: { readonly label: string; readonly value: string; readonly title: string }[] = [];
  if (telemetry.gh_runner_revision !== null) {
    items.push({
      label: "Rev",
      value: shortHash(telemetry.gh_runner_revision),
      title: telemetry.gh_runner_revision,
    });
  }
  if (telemetry.policy_hash !== null) {
    items.push({
      label: "Policy",
      value: shortHash(telemetry.policy_hash),
      title: telemetry.policy_hash,
    });
  }
  if (telemetry.knob_hash !== null) {
    items.push({
      label: "Knobs",
      value: shortHash(telemetry.knob_hash),
      title: telemetry.knob_hash,
    });
  }
  if (items.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px] tabular-nums">
      {items.map((item) => (
        <span key={item.label} className="inline-flex items-baseline gap-[5px]" title={item.title}>
          <span className="text-ink-muted">{item.label}</span>
          <code
            className={`${CODE} rounded border border-line bg-page px-1 py-px text-[11.5px] text-ink`}
          >
            {item.value}
          </code>
        </span>
      ))}
    </div>
  );
}

function HoldsBlock({
  telemetry,
  now,
}: {
  readonly telemetry: DispatcherTelemetry;
  readonly now: number;
}): ReactElement | null {
  const laneHolds = Object.entries(telemetry.lane_hold_reasons);
  if (
    telemetry.host_hold_reason === null &&
    telemetry.holds.length === 0 &&
    laneHolds.length === 0
  ) {
    return null;
  }
  return (
    <div className="mt-2 flex flex-col gap-1" data-testid="dispatcher-holds">
      {telemetry.host_hold_reason !== null && (
        <div className={alertClass("warn")} data-alert="warn">
          {`Host hold · ${telemetry.host_hold_reason}`}
        </div>
      )}
      {telemetry.holds.map((hold) => {
        const left = Math.max(0, Math.round(hold.deadline - now));
        return (
          <div
            key={`${hold.lane}:${hold.kind}:${String(hold.started_at)}`}
            className={alertClass("warn")}
          >
            {`Hold [${hold.lane}/${hold.kind}]${hold.reason ? `: ${hold.reason}` : ""} (${String(left)}s left)`}
          </div>
        );
      })}
      {laneHolds
        .filter(([lane]) => !telemetry.holds.some((h) => h.lane === lane))
        .map(([lane, reason]) => (
          <div key={lane} className={alertClass("warn")}>
            {`Lane hold [${lane}]: ${reason}`}
          </div>
        ))}
    </div>
  );
}

function MaterializeBlock({
  items,
}: {
  readonly items: readonly MaterializeBaseStatus[];
}): ReactElement | null {
  if (items.length === 0) return null;
  return (
    <ul
      className="mx-0 mt-2 mb-0 flex list-none flex-col gap-1.5 p-0"
      data-testid="dispatcher-materialize"
    >
      {items.map((item) => (
        <li
          key={item.base}
          className="flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1 rounded-md border border-line bg-page px-2 py-[5px] text-[12px]"
        >
          <code className={`${CODE} text-[11.5px] text-ink`}>{item.base}</code>
          <div className="ml-auto inline-flex items-center gap-2 tabular-nums">
            <span className="text-[11.5px] text-ink-secondary">
              {`${String(Math.round(item.elapsed_s))}s/${String(item.timeout_s)}s · #${String(item.attempts)}`}
            </span>
            <TelemetryPill pill={MATERIALIZE_PILLS[item.state]} />
          </div>
          {item.last_error !== "" && (
            <div className={alertClass("error", "flex-[1_0_100%]")} data-alert="error">
              {item.last_error}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function LiveDriftBlock({ drift }: { readonly drift: LiveDriftSummary }): ReactElement {
  const { not_applied, unmanaged, pending_reboot } = drift.counts;
  const total = not_applied + unmanaged + pending_reboot;
  return (
    <div
      className="mt-2 flex flex-wrap items-center gap-2 text-[12px] tabular-nums"
      data-testid="dispatcher-live-drift"
    >
      <span className="text-ink-muted">Live drift</span>
      <Tag warn={not_applied > 0}>{`${String(not_applied)} not applied`}</Tag>
      <Tag warn={unmanaged > 0}>{`${String(unmanaged)} unmanaged`}</Tag>
      <Tag warn={pending_reboot > 0}>{`${String(pending_reboot)} pending reboot`}</Tag>
      <Tag warn={total > 0 && !drift.enforce}>{drift.enforce ? "enforce" : "audit"}</Tag>
    </div>
  );
}

function ProjectQuotasBlock({
  quotas,
}: {
  readonly quotas: ProjectQuotaStatus;
}): ReactElement | null {
  const entries = Object.entries(quotas.projects).sort(
    ([aName, a], [bName, b]) => b.used_bytes - a.used_bytes || aName.localeCompare(bName),
  );
  if (entries.length === 0) return null;
  return (
    <div className="mt-2.5" data-testid="dispatcher-project-quotas">
      <div className="mb-1 text-[11.5px] font-medium text-ink-muted">
        {`Project quotas (${quotas.fs_type.toUpperCase()})`}
      </div>
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {entries.map(([name, entry]) => {
          const usedPct =
            entry.limit_bytes !== null && entry.limit_bytes > 0
              ? Math.min(100, (entry.used_bytes / entry.limit_bytes) * 100)
              : null;
          return (
            <li
              key={name}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-page px-2 py-1 text-[12px] tabular-nums"
            >
              <code className={`${CODE} text-[11.5px] text-ink`}>{name}</code>
              <span className="text-[11.5px] text-ink-secondary">
                {entry.limit_bytes !== null
                  ? `${binaryBytes(entry.used_bytes)} / ${binaryBytes(entry.limit_bytes)}${usedPct !== null ? ` (${pct(usedPct)})` : ""}`
                  : `${binaryBytes(entry.used_bytes)} (no limit)`}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function DispatcherTelemetrySection(props: {
  readonly telemetry: DispatcherTelemetry;
  readonly now: number;
}): ReactElement {
  const { telemetry, now } = props;
  return (
    <section className={SECTION} data-telemetry="dispatcher-telemetry">
      <div className={HEAD}>
        <div className={TITLE_GROUP}>
          <h3 className={TITLE}>Dispatcher</h3>
          <span className={AGE}>{formatRelativeAge(now - telemetry.observed_at)}</span>
        </div>
        <TelemetryPill pill={overallPill(telemetry)} />
      </div>
      <VersionsMeta telemetry={telemetry} />
      <HoldsBlock telemetry={telemetry} now={now} />
      <MaterializeBlock items={telemetry.materialize} />
      {telemetry.live_drift !== null && <LiveDriftBlock drift={telemetry.live_drift} />}
      {telemetry.project_quotas !== null && (
        <ProjectQuotasBlock quotas={telemetry.project_quotas} />
      )}
    </section>
  );
}
