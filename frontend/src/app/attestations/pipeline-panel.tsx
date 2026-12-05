// "Attestation pipeline & worker fleet": stage latencies and per-worker outbox health.
import type { ReactElement } from "react";

import { cn } from "../cn";
import { PILL, STATUS_ICON } from "../ui/dashboard";
import {
  BADGE,
  MONO,
  NUM,
  PANEL_DESC,
  PANEL_HEAD,
  PANEL_TITLE,
  STAGE_FILL,
  SWATCH,
  TD,
  TD_LABEL_SMALL,
  TEXT_WARN,
  TH,
} from "./styles";
import type { FleetRow, StageRow } from "./summary-model";

const STAGE_GRID =
  "grid grid-cols-[minmax(112px,136px)_minmax(60px,1fr)_minmax(92px,max-content)] items-center gap-2.5 compact:grid-cols-[minmax(96px,118px)_minmax(32px,1fr)_max-content] compact:gap-1.5";
const STAGE_DIST = "text-right whitespace-nowrap text-ink-secondary tabular-nums";
/** A fleet row is a three-column card on a phone. */
const FLEET_ROW =
  "compact:grid compact:grid-cols-[repeat(3,minmax(0,1fr))] compact:gap-x-2 compact:gap-y-1.5 compact:rounded-lg compact:border compact:border-line compact:bg-page compact:px-2.5 compact:py-[9px]";

function stageBorder(stage: StageRow): string {
  if (stage.warn) return "border-[color-mix(in_srgb,var(--warning)_60%,var(--border))]";
  return stage.activeCount > 0
    ? "border-[color-mix(in_srgb,var(--series-1)_50%,var(--border))]"
    : "border-line";
}

const FLEET_COLUMNS = ["Worker", "Status", "Soldr", "Active", "CPU", "Outbox", "Delivery"] as const;
const STATUS_ICONS = { live: "●", stale: "▲", none: "○" } as const;

function Stage({ stage }: { readonly stage: StageRow }): ReactElement {
  return (
    <li
      className={`${STAGE_GRID} rounded-md border bg-page px-2 py-1 text-[12px] ${stageBorder(stage)}`}
    >
      <span className="inline-flex items-center gap-1.5 font-medium whitespace-nowrap">
        <span className={`${SWATCH} ${STAGE_FILL[stage.stage]}`} />
        <span>{stage.label}</span>
        {stage.activeCount > 0 && (
          <span className="rounded-full bg-[color-mix(in_srgb,var(--series-1)_18%,transparent)] px-1.5 py-px text-[10.5px] font-semibold text-active-ink">{`${String(stage.activeCount)} live`}</span>
        )}
      </span>
      <span className="block h-1.5 overflow-hidden rounded-full bg-grid">
        <span
          className={`block h-full rounded-[inherit] ${STAGE_FILL[stage.stage]}`}
          style={{ width: `${stage.sharePct.toFixed(1)}%` }}
        />
      </span>
      <span className={STAGE_DIST}>{stage.dist}</span>
    </li>
  );
}

function Delivery({ delivery }: { readonly delivery: FleetRow["delivery"] }): ReactElement {
  if (delivery.kind === "fault") {
    return (
      <span className={BADGE.fail} title={delivery.error}>
        {`✕ ${delivery.short}`}
      </span>
    );
  }
  if (delivery.kind === "warn") return <span className={TEXT_WARN}>{delivery.text}</span>;
  return <>{delivery.text}</>;
}

function Worker({ row }: { readonly row: FleetRow }): ReactElement {
  return (
    <>
      <tr className={FLEET_ROW}>
        <td
          className={`${TD} whitespace-nowrap compact:col-[1/3] compact:row-start-1 compact:self-center`}
          data-label="Worker"
        >
          <strong>{row.label}</strong>
        </td>
        <td
          className={`${TD} compact:col-start-3 compact:row-start-1 compact:justify-self-end`}
          data-label="Status"
        >
          <span className={PILL} data-status={row.pill}>
            <span className={STATUS_ICON[row.pill]}>{STATUS_ICONS[row.pill]}</span>
            <span>{row.state}</span>
          </span>
        </td>
        <td className={`${TD} ${MONO} ${NUM} ${TD_LABEL_SMALL}`} data-label="Soldr">
          {row.version}
        </td>
        <td className={`${TD} ${NUM} ${TD_LABEL_SMALL}`} data-label="Active">
          {row.active}
        </td>
        <td className={`${TD} ${NUM} ${TD_LABEL_SMALL}`} data-label="CPU">
          {row.cpu}
        </td>
        <td
          className={cn(TD, NUM, TD_LABEL_SMALL, "compact:col-[1/2]", row.outboxWarn && TEXT_WARN)}
          data-label="Outbox"
          data-warn={row.outboxWarn ? "" : undefined}
        >
          {row.outbox}
        </td>
        <td className={`${TD} ${NUM} ${TD_LABEL_SMALL} compact:col-[2/4]`} data-label="Delivery">
          <Delivery delivery={row.delivery} />
        </td>
      </tr>
      {row.delivery.kind === "fault" && (
        <tr
          className="compact:-mt-1 compact:block compact:overflow-hidden compact:rounded-md compact:border compact:border-[color-mix(in_srgb,var(--danger)_45%,var(--border))]"
          data-attest="fault-row"
        >
          <td
            className="border-b border-line bg-[color-mix(in_srgb,var(--danger)_8%,var(--page))] px-1.5 py-[7px] text-left align-middle text-[11.5px] wrap-break-word whitespace-normal compact:block compact:border-0"
            colSpan={FLEET_COLUMNS.length}
          >
            <span className="font-semibold text-danger-ink">{`${row.label} delivery fault: `}</span>
            <code className="font-code text-[11px] wrap-anywhere text-ink">
              {row.delivery.error}
            </code>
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
      <div className={PANEL_HEAD}>
        <div className="min-w-0">
          <h3 className={PANEL_TITLE}>Attestation pipeline & worker fleet</h3>
          <p className={PANEL_DESC}>
            Stage latencies (24h p50 / p95), live stage occupancy, and per-worker Signal outbox
            health.
          </p>
        </div>
      </div>
      <div
        className={`${STAGE_GRID} px-2 pb-1 text-[10.5px] font-semibold tracking-[0.03em] text-ink-muted uppercase`}
      >
        <span>Stage</span>
        <span>Latency share</span>
        <span className={STAGE_DIST}>24h p50 / p95</span>
      </div>
      <ol
        className="m-0 mb-3 flex list-none flex-col gap-1.5 p-0"
        aria-label="Attestation pipeline stages"
      >
        {props.stages.map((stage) => (
          <Stage key={stage.label} stage={stage} />
        ))}
      </ol>
      <div className="scroll-shadow-x mb-0 max-w-full overflow-x-auto" data-ui="scroll">
        <table className="w-full min-w-[440px] border-collapse text-[12px] compact:min-w-0">
          <thead className="compact:hidden">
            <tr>
              {FLEET_COLUMNS.map((column) => (
                <th key={column} className={TH}>
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="compact:flex compact:flex-col compact:gap-2">
            {props.fleet.length === 0 ? (
              <tr className={FLEET_ROW}>
                <td
                  className={`${TD} text-ink-muted`}
                  data-attest="empty-cell"
                  colSpan={FLEET_COLUMNS.length}
                >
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
