// The summary card on the Utilization tab: running jobs, then one block per host
// with CI build load beside attestation work.
import type { ReactElement } from "react";

import type { Attestation } from "../../api";
import { duration, pct } from "../../format";
import { cn } from "../cn";
import { HardwareLine } from "../hosts/hardware-line";
import { TelemetryPill } from "../hosts/telemetry-pill";
import { AdminJobs } from "./admin-jobs";
import {
  MAX_LISTED_REQUESTS,
  type HostLoadView,
  type RunnerSummaryView,
} from "./runner-summary-model";
import { NET_TITLE } from "../shell/chart-head";

const LANES_TITLE =
  "Busy / max slots per dispatcher lane, from the running dispatcher's config. Host capacity is min(cap, sum of lane max).";

const DESCRIPTION =
  "CI build load is running jobs / configured slots; pool reservations and routing can reduce availability. Attestations are soldr paired-worker requests (e.g. cargo clippy for a crate) running on the same host, with their share of host CPU.";

function Tile(props: {
  readonly label: string;
  readonly value: string;
  readonly detail: string | undefined;
  readonly className?: string;
  readonly title?: string | undefined;
}): ReactElement {
  return (
    <div className={cn("tile", props.className)} title={props.title}>
      <div className="tile-label">{props.label}</div>
      <div className="tile-value">{props.value}</div>
      {props.detail !== undefined && <div className="tile-detail">{props.detail}</div>}
    </div>
  );
}

/**
 * The host name, and for hosts with network telemetry a button that opens the
 * downloads dialog. The legacy downloads module finds both by their data
 * attributes.
 */
function Head({ load }: { readonly load: HostLoadView }): ReactElement {
  const { downloads, deploy } = load;
  return (
    <div
      className="group/title mb-1.5 flex items-center justify-between gap-2"
      data-host-load-head=""
      data-worker-downloads={downloads === undefined ? undefined : load.id}
    >
      <h3 className={cn("host-load-name m-0", downloads !== undefined && NET_TITLE)}>
        {load.label}
      </h3>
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

function Requests({ attestation }: { readonly attestation: Attestation }): ReactElement | null {
  const { requests } = attestation;
  if (requests.length === 0) return null;
  const hidden = requests.length - MAX_LISTED_REQUESTS;
  return (
    <ul className="attestation-requests">
      {requests.slice(0, MAX_LISTED_REQUESTS).map((request, index) => (
        // Requests carry no stable id; the list is short and re-sorted by the agent.
        <li key={index}>
          <span className="request-crate">{request.crate ?? "—"}</span>
          <code className="request-command">{request.command}</code>
          <span className="request-meta">
            {`${duration(request.elapsedS)} · CPU ${pct(request.cpuPct)}`}
          </span>
        </li>
      ))}
      {hidden > 0 && (
        <li className="text-[12px] text-ink-secondary italic">{`+${String(hidden)} more in Attestations tab`}</li>
      )}
    </ul>
  );
}

function HostLoad({ load }: { readonly load: HostLoadView }): ReactElement {
  const { admin, attestation } = load;
  return (
    <div className="host-load">
      <Head load={load} />
      <HardwareLine hardware={load.hardware} />
      <div className="host-load-pair">
        {admin === undefined ? (
          <Tile label="CI build load" value={load.ci} detail={load.detail} />
        ) : (
          <Tile
            label="Admin jobs running"
            value={admin.running}
            detail={load.detail ?? "—"}
            className="admin-jobs-summary"
            title={load.detail}
          />
        )}
        <Tile
          label="Attestations"
          value={attestation === undefined ? "None" : String(attestation.running)}
          detail={
            attestation === undefined
              ? "No paired worker reporting"
              : `CPU ${pct(attestation.cpuPct)} of host`
          }
        />
      </div>
      {admin !== undefined && <AdminJobs admin={admin} />}
      {load.lanes !== undefined && (
        <p className="host-lanes" title={LANES_TITLE}>
          {load.lanes}
        </p>
      )}
      {attestation !== undefined && <Requests attestation={attestation} />}
    </div>
  );
}

export function RunnerSummary({ total, loads }: RunnerSummaryView): ReactElement {
  return (
    <>
      <h2>{`GitHub Actions jobs running on Dell runners: ${total}`}</h2>
      <p className="chart-desc">{DESCRIPTION}</p>
      <div className="host-loads">
        {loads.map((load) => (
          <HostLoad key={load.id} load={load} />
        ))}
      </div>
    </>
  );
}
