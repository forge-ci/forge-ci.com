// The summary card on the Utilization tab: running jobs, then one block per host
// with CI build load beside attestation work.
import type { ReactElement } from "react";

import type { Attestation, HostSlots } from "../../api";
import { duration, pct } from "../../format";
import { cn } from "../cn";
import { HardwareLine } from "../hosts/hardware-line";
import { TelemetryPill } from "../hosts/telemetry-pill";
import { AdminJobs } from "./admin-jobs";
import { FleetSlots, HostLaneSlots } from "./slot-breakdown";
import {
  attestationText,
  MAX_LISTED_REQUESTS,
  type FleetPowerView,
  type HostLoadView,
  type RunnerSummaryView,
} from "./runner-summary-model";
import { NET_TITLE } from "../shell/chart-head";
import { CHART_DESC, CODE, H2, TILE_DETAIL, TILE_LABEL, TILE_VALUE } from "../ui/dashboard";

const REQUEST_ROW =
  "grid grid-cols-[minmax(4em,max-content)_minmax(0,1fr)_max-content] gap-2 border-t border-line py-0.5 tabular-nums";

const SLOTS_TITLE =
  "Running attestation requests / warm slots the paired worker allocates up to, as soldr reports it.";

const DESCRIPTION =
  "Lanes share each host’s dynamic cap. Hover a host’s lane preview for details or click to open GitOps. Fleet queues include unplaced demand when Signal reports an organization total. Attestations are soldr paired-worker requests and show their share of host CPU.";

function Tile(props: {
  readonly label: string;
  readonly value: string;
  readonly detail: string | undefined;
  /** Names the tile for tests. */
  readonly hook?: string;
  /** Cut a long detail short with an ellipsis; `title` then holds the full text. */
  readonly truncate?: boolean;
  readonly title?: string | undefined;
}): ReactElement {
  return (
    <div data-ui={props.hook} title={props.title}>
      <div className={TILE_LABEL}>{props.label}</div>
      <div className={TILE_VALUE} data-ui="tile-value">
        {props.value}
      </div>
      {props.detail !== undefined && (
        <div className={cn(TILE_DETAIL, props.truncate === true && "truncate")}>{props.detail}</div>
      )}
    </div>
  );
}

/**
 * The host name, and for hosts with network telemetry a button that opens the
 * downloads dialog. The legacy downloads module finds both by their data
 * attributes.
 */
function Head({ load }: { readonly load: HostLoadView }): ReactElement {
  const { downloads, deploy, power, operatingHours, scheduledOff } = load;
  return (
    <div
      className="group/title mb-1.5 flex flex-wrap items-center justify-between gap-2"
      data-host-load-head=""
      data-worker-downloads={downloads === undefined ? undefined : load.id}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className={cn("m-0 text-[15px] font-bold", downloads !== undefined && NET_TITLE)}>
          {load.label}
        </h3>
        {operatingHours !== undefined && (
          <span
            className="rounded-full border border-line bg-page px-2 py-px text-[11px] font-medium text-ink-secondary"
            data-ui="operating-hours"
          >
            {operatingHours}
          </span>
        )}
        {scheduledOff === true && (
          <span
            className="rounded-full border border-line bg-page px-2 py-px text-[11px] font-medium text-ink-muted"
            data-ui="scheduled-off"
          >
            Scheduled off
          </span>
        )}
      </div>
      {power !== undefined && <TelemetryPill pill={power.pill} title={power.title} />}
      {downloads !== undefined && (
        <button
          type="button"
          className={cn(
            "inline-flex cursor-pointer items-center gap-[5px] rounded-full border border-line bg-page px-2 py-px font-[family-name:inherit] text-[11.5px] leading-[1.4] font-medium whitespace-nowrap tabular-nums",
            "[transition:border-color_120ms_ease,color_120ms_ease,background-color_120ms_ease]",
            "hover:border-axis hover:bg-surface hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-series-1",
            downloads.active ? "text-ink" : "text-ink-secondary",
          )}
          data-active={downloads.active ? "" : undefined}
          data-worker-downloads-trigger={load.id}
          aria-haspopup="dialog"
          aria-label={`${load.label} network downloads: ${downloads.text}`}
        >
          <span
            className="inline-block size-1.5 flex-none rounded-full"
            data-net="host-dot"
            aria-hidden="true"
            style={{ backgroundColor: `var(--series-${String(load.series)})` }}
          />
          <span>{downloads.text}</span>
        </button>
      )}
      {deploy !== undefined && <TelemetryPill pill={deploy.pill} title={deploy.title} />}
    </div>
  );
}

function FleetPowerStrip({ summary }: { readonly summary: FleetPowerView }): ReactElement {
  return (
    <div
      className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-lg border border-line bg-page px-3 py-2 text-[12px] tabular-nums"
      data-ui="fleet-power-strip"
    >
      <span className="font-semibold text-ink">Fleet power &amp; circuit budget</span>
      <span className="text-ink-secondary">
        Live CPU <strong className="font-semibold text-ink">{summary.cpuPowerText}</strong>
      </span>
      {summary.chassisPowerText !== undefined && (
        <span className="text-ink-secondary">
          Chassis <strong className="font-semibold text-ink">{summary.chassisPowerText}</strong>
        </span>
      )}
      {summary.tdpReductionText !== undefined && (
        <span className="font-medium text-good-ink">{summary.tdpReductionText}</span>
      )}
      {summary.circuitHeadroomText !== undefined && (
        <span
          className={summary.circuitWarn ? "font-medium text-warning-ink" : "text-ink-secondary"}
        >
          Circuit <strong className="font-semibold text-ink">{summary.circuitHeadroomText}</strong>
          {summary.circuitText !== undefined ? ` · ${summary.circuitText}` : ""}
        </span>
      )}
      {summary.driftedHosts > 0 && (
        <span className="font-medium text-warning-ink">
          {`▲ ${String(summary.driftedHosts)} host${summary.driftedHosts === 1 ? "" : "s"} drifted`}
        </span>
      )}
    </div>
  );
}

function Requests({ attestation }: { readonly attestation: Attestation }): ReactElement | null {
  const { requests } = attestation;
  if (requests.length === 0) return null;
  const hidden = requests.length - MAX_LISTED_REQUESTS;
  return (
    <ul className="mx-0 mt-2 mb-0 list-none p-0 text-[12px]" data-ui="requests">
      {requests.slice(0, MAX_LISTED_REQUESTS).map((request, index) => (
        // Requests carry no stable id; the list is short and re-sorted by the agent.
        <li key={index} className={REQUEST_ROW}>
          <span>{request.crate ?? "—"}</span>
          <code className={`${CODE} truncate`}>{request.command}</code>
          <span className="text-ink-muted">
            {`${duration(request.elapsedS)} · CPU ${pct(request.cpuPct)}`}
          </span>
        </li>
      ))}
      {hidden > 0 && (
        <li className={`${REQUEST_ROW} text-ink-secondary italic`}>
          {`+${String(hidden)} more in Attestations tab`}
        </li>
      )}
    </ul>
  );
}

function totalStaticCap(slots: HostSlots): number | null {
  const list = slots.static_lanes ?? [];
  if (list.length > 0) {
    let total = 0;
    let hasCap = false;
    for (const lane of list) {
      if (lane.cap !== null) {
        total += lane.cap;
        hasCap = true;
      }
    }
    return hasCap ? total : null;
  }
  return slots.static?.cap ?? null;
}

function HostLoad({
  load,
  onOpenGitOps,
}: {
  readonly load: HostLoadView;
  readonly onOpenGitOps?: (() => void) | undefined;
}): ReactElement {
  const { admin, attestation, slots } = load;
  return (
    <div data-ui="host-load">
      <Head load={load} />
      <HardwareLine hardware={load.hardware} />
      <div className="grid grid-cols-[repeat(2,minmax(0,1fr))] gap-x-4 gap-y-3">
        {admin === undefined ? (
          <Tile
            label={slots === undefined ? "Busy / total slots" : "Busy / dynamic cap / static"}
            value={
              slots === undefined
                ? load.ci
                : `${String(slots.busy)} / ${String(slots.dynamic_cap ?? "—")} / ${String(totalStaticCap(slots) ?? "—")}`
            }
            detail={load.detail}
          />
        ) : (
          <Tile
            label="Admin jobs running"
            value={admin.running}
            detail={load.detail ?? "—"}
            hook="admin-summary"
            truncate
            title={load.detail}
          />
        )}
        <Tile
          label="Attestations"
          value={attestation === undefined ? "None" : attestationText(attestation)}
          title={attestation?.slots === undefined ? undefined : SLOTS_TITLE}
          detail={
            attestation === undefined
              ? "No paired worker reporting"
              : `CPU ${pct(attestation.cpuPct)} of host`
          }
        />
      </div>
      {admin !== undefined && <AdminJobs admin={admin} />}
      {slots !== undefined && <HostLaneSlots slots={slots} onOpenGitOps={onOpenGitOps} />}
      {attestation !== undefined && <Requests attestation={attestation} />}
    </div>
  );
}

export interface RunnerSummaryProps extends RunnerSummaryView {
  readonly onOpenGitOps?: (() => void) | undefined;
}

export function RunnerSummary({
  total,
  loads,
  fleet,
  fleetPower,
  onOpenGitOps,
}: RunnerSummaryProps): ReactElement {
  return (
    <>
      <h2 className={H2}>{`GitHub Actions jobs running on Dell runners: ${total}`}</h2>
      <p className={CHART_DESC}>{DESCRIPTION}</p>
      {fleetPower !== undefined && <FleetPowerStrip summary={fleetPower} />}
      {fleet !== undefined && fleet.length > 0 && <FleetSlots fleet={fleet} />}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,320px),1fr))] gap-x-6 gap-y-4">
        {loads.map((load) => (
          <HostLoad key={load.id} load={load} onOpenGitOps={onOpenGitOps} />
        ))}
      </div>
    </>
  );
}
