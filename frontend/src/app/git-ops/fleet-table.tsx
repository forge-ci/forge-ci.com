// The Fleet policy table: one row per host with its state, capacity and any
// drain or rollout in progress.
import type { ReactElement } from "react";

import { binaryBytes } from "../../format";
import { buildHostLaneViews } from "../../git-ops-view";
import type { FleetHostPayload, FleetPolicyPayload } from "../../git-ops/schemas";
import {
  parseDeployMode,
  parseDiskJanitor,
  parseDispatcherTelemetry,
  type DiskJanitorMount,
  type DiskJanitorState,
  type DiskJanitorStatus,
  type DispatcherTelemetry,
  type StaticLaneStatus,
} from "../../host-telemetry";
import { formatDateTime, fromUnixSeconds } from "../../time";
import { formatOperatingHoursBadge, parseOperatingHours } from "../../operating-hours";
import { DeployModeInline } from "../hosts/telemetry";
import { janitorPill } from "../hosts/telemetry-model";
import { TelemetryPill } from "../hosts/telemetry-pill";
import { alertClass } from "../hosts/telemetry-ui";
import { StaticBadge, StaticStatusPill, staticLaneTooltip } from "../ui/static-lane";
import { DeployStatusLines, parseDeployStatus, parseDeployVerdict } from "./deploy-status";
import { LaneChip } from "./host-summary";
import { SCROLL } from "../ui/dashboard";
import { styles } from "./styles";

const STATES: Readonly<Record<FleetHostPayload["state"], string>> = {
  serving: "Serving",
  draining: "Draining",
  deploying: "Deploying",
  offline: "Offline",
  scheduled_off: "Scheduled off",
  unknown: "Awaiting host policy telemetry",
};

/** The autonomous deploy mode writes its own drain and deploy markers under this name. */
const DEPLOY_MODE_OWNER = "forge-deploy-mode";

export function formatDeadline(seconds: number): string {
  return formatDateTime(fromUnixSeconds(seconds));
}

export function hostStaticLanes(entry: FleetHostPayload): readonly StaticLaneStatus[] {
  if (entry.static_lanes.length > 0) return entry.static_lanes;
  return parseDispatcherTelemetry(entry.dispatcher_telemetry)?.static_lanes ?? [];
}

function formatStaticSlotsCount(lane: StaticLaneStatus): string | null {
  if (lane.busy !== null && lane.count !== null) {
    return `${String(lane.busy)}/${String(lane.count)} busy`;
  }
  if (lane.online !== null && lane.count !== null) {
    return `${String(lane.online)}/${String(lane.count)} online`;
  }
  if (lane.count !== null) return `${String(lane.count)} cap`;
  return null;
}

function StaticLaneChip({ lane }: { readonly lane: StaticLaneStatus }): ReactElement {
  const tooltip = staticLaneTooltip(lane);
  const countText = formatStaticSlotsCount(lane);
  return (
    <span
      className={`${styles.laneChip} ${styles.laneFresh}`}
      title={tooltip}
      data-ops="static-lane-chip"
    >
      <span className={styles.laneGroup}>
        <span className={styles.laneName}>{lane.lane}</span>
        <StaticBadge />
        <StaticStatusPill status={lane.status} title={tooltip} />
        {countText !== null && <span className={styles.laneSlots}>{countText}</span>}
      </span>
    </span>
  );
}

function Capacity({ entry }: { readonly entry: FleetHostPayload }): ReactElement | string {
  const staticLanes = hostStaticLanes(entry);
  if (entry.lanes.length > 0 || staticLanes.length > 0) {
    return (
      <div className={styles.fleetLanes}>
        {buildHostLaneViews(entry.host, entry.lanes).map((lane) => (
          <LaneChip key={lane.lane} lane={lane} />
        ))}
        {staticLanes.map((lane) => (
          <StaticLaneChip key={`static:${lane.lane}`} lane={lane} />
        ))}
      </div>
    );
  }
  if (entry.capacity === null || entry.busy === null || entry.queued === null) {
    return "Unavailable";
  }
  return `${String(entry.busy)}/${String(entry.capacity)} busy · ${String(entry.queued)} queued`;
}

function DeployMode({ value }: { readonly value: unknown }): ReactElement | null {
  const status = parseDeployMode(value);
  return status === undefined ? null : <DeployModeInline status={status} />;
}

type Drain = NonNullable<FleetHostPayload["drain"]>;
type Deploy = NonNullable<FleetHostPayload["deploy"]>;

function DrainLines({ drain }: { readonly drain: Drain }): ReactElement {
  const deadline = drain.expires_at === null ? "Unavailable" : formatDeadline(drain.expires_at);
  return (
    <>
      <div>{`Drain owner · ${drain.owner ?? "Unavailable"}`}</div>
      <div>{`Reason · ${drain.reason ?? "Unavailable"}`}</div>
      <div>{`Deadline · ${deadline}`}</div>
    </>
  );
}

function DeployLines({ deploy }: { readonly deploy: Deploy }): ReactElement {
  return (
    <>
      <div>{`Rollout step · ${deploy.step ?? "Unavailable"}`}</div>
      <div>{`Ref · ${deploy.ref ?? "Unavailable"}`}</div>
      <div>{`Lock owner · ${deploy.owner ?? "Unavailable"}`}</div>
    </>
  );
}

function Markers({ entry }: { readonly entry: FleetHostPayload }): ReactElement {
  const hasDeployMode = parseDeployMode(entry.deploy_mode) !== undefined;
  // Deploy mode already explains the markers it wrote itself.
  const own = (owner: string | null | undefined): boolean =>
    hasDeployMode && owner === DEPLOY_MODE_OWNER;
  const drain = own(entry.drain?.owner) ? null : entry.drain;
  const deploy = own(entry.deploy?.owner) ? null : entry.deploy;
  if (drain === null && deploy === null && !hasDeployMode) return <div>—</div>;
  return (
    <div>
      {drain !== null && <DrainLines drain={drain} />}
      {deploy !== null && <DeployLines deploy={deploy} />}
      {hasDeployMode && <DeployMode value={entry.deploy_mode} />}
    </div>
  );
}

const JANITOR_STATE_RANK: Readonly<Record<DiskJanitorState, number>> = {
  ok: 0,
  warn: 1,
  prune: 2,
  emergency: 3,
};

function worstJanitorMount(janitor: DiskJanitorStatus): DiskJanitorMount | undefined {
  let worst: DiskJanitorMount | undefined;
  for (const mount of janitor.mounts) {
    if (worst === undefined) {
      worst = mount;
      continue;
    }
    const rankDiff = JANITOR_STATE_RANK[mount.state] - JANITOR_STATE_RANK[worst.state];
    if (rankDiff > 0 || (rankDiff === 0 && (mount.used_pct ?? -1) > (worst.used_pct ?? -1))) {
      worst = mount;
    }
  }
  return worst;
}

function JanitorCompact({ janitor }: { readonly janitor: DiskJanitorStatus }): ReactElement {
  const worst = worstJanitorMount(janitor);
  const summary =
    worst !== undefined && worst.used_pct !== null
      ? worst.target_pct !== null
        ? `${worst.path} ${String(Math.round(worst.used_pct))}%/${String(Math.round(worst.target_pct))}%`
        : `${worst.path} ${String(Math.round(worst.used_pct))}%`
      : null;
  return (
    <div className="mt-1.5 flex flex-col items-start gap-1" data-telemetry="fleet-disk-janitor">
      <TelemetryPill pill={janitorPill(janitor.overall_state, "Janitor")} />
      {summary !== null && <div className="text-[11.5px] text-ink-secondary">{summary}</div>}
    </div>
  );
}

function shortHash(value: string): string {
  const clean = value.startsWith("sha256:") ? value.slice("sha256:".length) : value;
  return clean.slice(0, 12);
}

function formatDispatcherVersions(telemetry: DispatcherTelemetry): string[] {
  const parts: string[] = [];
  if (telemetry.gh_runner_revision !== null) {
    parts.push(`rev ${shortHash(telemetry.gh_runner_revision)}`);
  }
  if (telemetry.policy_hash !== null) {
    parts.push(`policy ${shortHash(telemetry.policy_hash)}`);
  }
  if (telemetry.knob_hash !== null) {
    parts.push(`knobs ${shortHash(telemetry.knob_hash)}`);
  }
  return parts;
}

function formatDispatcherHolds(telemetry: DispatcherTelemetry): string[] {
  const parts: string[] = [];
  if (telemetry.host_hold_reason !== null) parts.push(`host: ${telemetry.host_hold_reason}`);
  for (const [lane, reason] of Object.entries(telemetry.lane_hold_reasons)) {
    parts.push(`${lane}: ${reason}`);
  }
  for (const hold of telemetry.holds) {
    if (!(hold.lane in telemetry.lane_hold_reasons)) {
      parts.push(`${hold.lane}/${hold.kind}${hold.reason !== "" ? `: ${hold.reason}` : ""}`);
    }
  }
  return parts;
}

function formatProjectQuotasLine(telemetry: DispatcherTelemetry): string | null {
  const quotas = telemetry.project_quotas;
  if (quotas === null) return null;
  const entries = Object.entries(quotas.projects).sort(
    ([aName, a], [bName, b]) => b.used_bytes - a.used_bytes || aName.localeCompare(bName),
  );
  if (entries.length === 0) return null;
  const summary = entries
    .slice(0, 3)
    .map(([name, q]) =>
      q.limit_bytes !== null
        ? `${name} ${binaryBytes(q.used_bytes)}/${binaryBytes(q.limit_bytes)}`
        : `${name} ${binaryBytes(q.used_bytes)}`,
    )
    .join(" · ");
  return `${quotas.fs_type.toUpperCase()} quotas · ${summary}`;
}

function DispatcherCompact({
  telemetry,
}: {
  readonly telemetry: DispatcherTelemetry;
}): ReactElement | null {
  const versionParts = formatDispatcherVersions(telemetry);
  const holdParts = formatDispatcherHolds(telemetry);
  const quotasLine = formatProjectQuotasLine(telemetry);
  const hasAny =
    versionParts.length > 0 ||
    holdParts.length > 0 ||
    telemetry.materialize.length > 0 ||
    telemetry.live_drift !== null ||
    quotasLine !== null;
  if (!hasAny) return null;

  return (
    <div className="mt-1.5 flex flex-col gap-1 text-[11.5px]">
      {versionParts.length > 0 && (
        <div className="text-ink-secondary tabular-nums" data-testid="fleet-versions">
          {versionParts.join(" · ")}
        </div>
      )}
      {holdParts.length > 0 && (
        <div className={alertClass("warn", "text-[11.5px]")} data-testid="fleet-holds">
          {`Holds · ${holdParts.join(" · ")}`}
        </div>
      )}
      {telemetry.materialize.length > 0 && (
        <div className="text-ink-secondary tabular-nums" data-testid="fleet-materialize">
          {`Materialize · ${telemetry.materialize
            .map(
              (m) =>
                `${m.base} ${m.state} (${String(Math.round(m.elapsed_s))}s/${String(m.timeout_s)}s)`,
            )
            .join(", ")}`}
        </div>
      )}
      {telemetry.live_drift !== null && (
        <div className="text-ink-secondary tabular-nums" data-testid="fleet-live-drift">
          {`Drift · not_applied=${String(telemetry.live_drift.counts.not_applied)}, unmanaged=${String(telemetry.live_drift.counts.unmanaged)}, pending_reboot=${String(telemetry.live_drift.counts.pending_reboot)}`}
        </div>
      )}
      {quotasLine !== null && (
        <div className="text-ink-secondary tabular-nums" data-testid="fleet-project-quotas">
          {quotasLine}
        </div>
      )}
    </div>
  );
}

function StaticLanesCompact({
  lanes,
}: {
  readonly lanes: readonly StaticLaneStatus[];
}): ReactElement {
  return (
    <div className="mt-1.5 flex flex-col gap-1 text-[11.5px]" data-telemetry="fleet-static-lanes">
      {lanes.map((lane) => {
        const tooltip = staticLaneTooltip(lane);
        return (
          <div key={lane.lane} className="flex flex-wrap items-center gap-1.5" title={tooltip}>
            <StaticBadge />
            <span className="font-medium text-ink">{lane.lane}</span>
            <StaticStatusPill status={lane.status} title={tooltip} />
          </div>
        );
      })}
    </div>
  );
}

function StateCell({ entry }: { readonly entry: FleetHostPayload }): ReactElement {
  const janitor = parseDiskJanitor(entry.disk_janitor);
  const dispatcherTelemetry = parseDispatcherTelemetry(entry.dispatcher_telemetry);
  const staticLanes = hostStaticLanes(entry);
  return (
    <div>
      <div>{STATES[entry.state]}</div>
      {janitor !== undefined && <JanitorCompact janitor={janitor} />}
      {dispatcherTelemetry !== undefined && <DispatcherCompact telemetry={dispatcherTelemetry} />}
      {staticLanes.length > 0 && <StaticLanesCompact lanes={staticLanes} />}
      {entry.health_red_reasons.length > 0 && (
        <div
          className={alertClass("error", "mt-1.5 flex flex-col gap-0.5 text-[11.5px]")}
          data-testid="fleet-health-red"
        >
          {entry.health_red_reasons.map((reason) => (
            <div key={reason}>{reason}</div>
          ))}
        </div>
      )}
    </div>
  );
}

function DeployStatusCell({ entry }: { readonly entry: FleetHostPayload }): ReactElement {
  const status = parseDeployStatus(entry.deploy_status);
  if (status === undefined) return <div>Not reported</div>;
  return (
    <DeployStatusLines
      status={status}
      verdict={parseDeployVerdict(entry.deploy_verdict)}
      queued={entry.queued}
    />
  );
}

export function FleetTable({ data }: { readonly data: FleetPolicyPayload }): ReactElement {
  return (
    <div className={SCROLL} data-ui="scroll">
      <table className={styles.table}>
        <thead>
          <tr>
            {["Host", "State", "Capacity", "Deploy status", "Drain and rollout"].map((label) => (
              <th key={label} scope="col" className={styles.cell}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.hosts.map((entry) => {
            const ohBadge = formatOperatingHoursBadge(parseOperatingHours(entry.operating_hours));
            return (
              <tr key={entry.host} className={styles.row}>
                <td className={styles.cell}>
                  <div>{entry.host}</div>
                  {ohBadge !== null && (
                    <div
                      className="mt-0.5 text-[11px] text-ink-secondary"
                      data-ui="operating-hours"
                    >
                      {ohBadge}
                    </div>
                  )}
                </td>
                <td className={styles.cell}>
                  <StateCell entry={entry} />
                </td>
                <td className={styles.cell}>
                  <Capacity entry={entry} />
                </td>
                <td className={styles.cell}>
                  <DeployStatusCell entry={entry} />
                </td>
                <td className={styles.cell}>
                  <Markers entry={entry} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
