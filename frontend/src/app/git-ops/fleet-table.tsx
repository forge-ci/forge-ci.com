// The Fleet policy table: one row per host with its state, capacity and any
// drain or rollout in progress.
import type { ReactElement } from "react";

import { buildHostLaneViews } from "../../git-ops-view";
import type { FleetHostPayload, FleetPolicyPayload } from "../../git-ops/schemas";
import {
  parseDeployMode,
  parseDiskJanitor,
  type DiskJanitorMount,
  type DiskJanitorState,
  type DiskJanitorStatus,
} from "../../host-telemetry";
import { formatDateTime, fromUnixSeconds } from "../../time";
import { DeployModeInline } from "../hosts/telemetry";
import { janitorPill } from "../hosts/telemetry-model";
import { TelemetryPill } from "../hosts/telemetry-pill";
import { alertClass } from "../hosts/telemetry-ui";
import { DeployStatusLines, parseDeployStatus, parseDeployVerdict } from "./deploy-status";
import { LaneChip } from "./host-summary";
import { SCROLL } from "../ui/dashboard";
import { styles } from "./styles";

const STATES: Readonly<Record<FleetHostPayload["state"], string>> = {
  serving: "Serving",
  draining: "Draining",
  deploying: "Deploying",
  offline: "Offline",
  unknown: "Awaiting host policy telemetry",
};

/** The autonomous deploy mode writes its own drain and deploy markers under this name. */
const DEPLOY_MODE_OWNER = "forge-deploy-mode";

export function formatDeadline(seconds: number): string {
  return formatDateTime(fromUnixSeconds(seconds));
}

function Capacity({ entry }: { readonly entry: FleetHostPayload }): ReactElement | string {
  if (entry.lanes.length > 0) {
    return (
      <div className={styles.fleetLanes}>
        {buildHostLaneViews(entry.host, entry.lanes).map((lane) => (
          <LaneChip key={lane.lane} lane={lane} />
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

function StateCell({ entry }: { readonly entry: FleetHostPayload }): ReactElement {
  const janitor = parseDiskJanitor(entry.disk_janitor);
  return (
    <div>
      <div>{STATES[entry.state]}</div>
      {janitor !== undefined && <JanitorCompact janitor={janitor} />}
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
          {data.hosts.map((entry) => (
            <tr key={entry.host} className={styles.row}>
              <td className={styles.cell}>{entry.host}</td>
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
          ))}
        </tbody>
      </table>
    </div>
  );
}
