// "Attestation pipeline & worker fleet": stage latencies and per-worker outbox health.
import type { ReactElement } from "react";

import { cn } from "../cn";
import type { FleetRow, StageRow } from "./summary-model";

const FLEET_COLUMNS = ["Worker", "Status", "Soldr", "Active", "CPU", "Outbox", "Delivery"] as const;
const STATUS_ICONS = { live: "●", stale: "▲", none: "○" } as const;

function Stage({ stage }: { readonly stage: StageRow }): ReactElement {
  return (
    <li
      className={cn(
        "attest-stage-row",
        stage.activeCount > 0 && "is-active",
        stage.warn && "is-warn",
      )}
    >
      <span className="attest-stage-name">
        <span className={`attest-swatch ${stage.segCls}`} />
        <span>{stage.label}</span>
        {stage.activeCount > 0 && (
          <span className="attest-active-chip">{`${String(stage.activeCount)} live`}</span>
        )}
      </span>
      <span className="attest-stage-bar">
        <span
          className={`attest-stage-fill ${stage.segCls}`}
          style={{ width: `${stage.sharePct.toFixed(1)}%` }}
        />
      </span>
      <span className="attest-stage-dist">{stage.dist}</span>
    </li>
  );
}

function Delivery({ delivery }: { readonly delivery: FleetRow["delivery"] }): ReactElement {
  if (delivery.kind === "fault") {
    return (
      <span className="attest-badge attest-badge-fail" title={delivery.error}>
        {`✕ ${delivery.short}`}
      </span>
    );
  }
  if (delivery.kind === "warn") return <span className="attest-text-warn">{delivery.text}</span>;
  return <>{delivery.text}</>;
}

function Worker({ row }: { readonly row: FleetRow }): ReactElement {
  return (
    <>
      <tr>
        <td className="attest-worker-col attest-wf-worker" data-label="Worker">
          <strong>{row.label}</strong>
        </td>
        <td className="attest-wf-status" data-label="Status">
          <span className={`status status-${row.pill}`}>
            <span className="status-icon">{STATUS_ICONS[row.pill]}</span>
            <span>{row.state}</span>
          </span>
        </td>
        <td className="attest-mono attest-num attest-wf-ver" data-label="Soldr">
          {row.version}
        </td>
        <td className="attest-num attest-wf-active" data-label="Active">
          {row.active}
        </td>
        <td className="attest-num attest-wf-cpu" data-label="CPU">
          {row.cpu}
        </td>
        <td
          className={cn("attest-num attest-wf-outbox", row.outboxWarn && "attest-text-warn")}
          data-label="Outbox"
        >
          {row.outbox}
        </td>
        <td className="attest-num attest-wf-delivery" data-label="Delivery">
          <Delivery delivery={row.delivery} />
        </td>
      </tr>
      {row.delivery.kind === "fault" && (
        <tr className="attest-fleet-fault-row">
          <td colSpan={FLEET_COLUMNS.length}>
            <span className="attest-fleet-fault-label">{`${row.label} delivery fault: `}</span>
            <code className="attest-fleet-fault-msg">{row.delivery.error}</code>
          </td>
        </tr>
      )}
    </>
  );
}

export function PipelinePanel(props: {
  readonly stages: readonly StageRow[];
  readonly fleet: readonly FleetRow[];
}): ReactElement {
  return (
    <>
      <div className="attest-panel-head">
        <div>
          <h3>Attestation pipeline & worker fleet</h3>
          <p className="chart-desc">
            Stage latencies (24h p50 / p95), live stage occupancy, and per-worker Signal outbox
            health.
          </p>
        </div>
      </div>
      <div className="attest-stage-colhead">
        <span>Stage</span>
        <span>Latency share</span>
        <span className="attest-stage-dist">24h p50 / p95</span>
      </div>
      <ol className="attest-stage-flow" aria-label="Attestation pipeline stages">
        {props.stages.map((stage) => (
          <Stage key={stage.label} stage={stage} />
        ))}
      </ol>
      <div className="ops-scroll attest-fleet-scroll">
        <table className="attest-table attest-fleet-table">
          <thead>
            <tr>
              {FLEET_COLUMNS.map((column) => (
                <th key={column}>{column}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {props.fleet.length === 0 ? (
              <tr>
                <td className="attest-empty-cell" colSpan={FLEET_COLUMNS.length}>
                  Waiting for worker fleet telemetry…
                </td>
              </tr>
            ) : (
              props.fleet.map((row) => <Worker key={row.id} row={row} />)
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
