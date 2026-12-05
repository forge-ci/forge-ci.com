// The Fleet policy table: one row per host with its state, capacity and any
// drain or rollout in progress.
import type { ReactElement } from "react";

import { buildHostLaneViews } from "../../git-ops-view";
import type { FleetHostPayload, FleetPolicyPayload } from "../../git-ops/schemas";
import { parseDeployMode } from "../../host-telemetry";
import { formatDateTime, fromUnixSeconds } from "../../time";
import { DeployModeInline } from "../hosts/telemetry";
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
              <td className={styles.cell}>{STATES[entry.state]}</td>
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
