// Contents of the pinned Network downloads dialog: scope, host filter, totals and the list.
import type { ReactElement } from "react";

import { bytes, rate } from "../../format";
import { cacheShareText, type NetworkDownloadsSummary } from "../../net-downloads";
import { DialogRow, HostDot, maxPrimary } from "./rows";

export const DIALOG_ID = "net-downloads-popover";
export const DIALOG_TITLE_ID = "net-downloads-popover-title";
const TOP_DIALOG_LIMIT = 10;

export type DialogScope = "live" | "window";

export interface HostFilter {
  readonly id: string;
  readonly label: string;
  readonly colorVar: string | undefined;
}

export interface DialogProps {
  /** Downloads of the selected host, or of the fleet. */
  readonly summary: NetworkDownloadsSummary;
  readonly windowLabel: string;
  readonly scope: DialogScope;
  readonly onScope: (scope: DialogScope) => void;
  /** Hosts that report downloads; `null` hides the filter. */
  readonly hostFilters: readonly HostFilter[] | null;
  readonly hostId: string | undefined;
  /** Label of the selected host, when it is known. */
  readonly hostLabel: string | undefined;
  readonly onHost: (hostId: string | undefined) => void;
}

function Stat(props: {
  readonly label: string;
  readonly value: string;
  readonly detail: string;
}): ReactElement {
  return (
    <div className="net-popover-stat">
      <div className="tile-label">{props.label}</div>
      <div className="net-popover-stat-value">{props.value}</div>
      <div className="tile-detail">{props.detail}</div>
    </div>
  );
}

function Body({ summary, scope, windowLabel, hostLabel }: DialogProps): ReactElement {
  if (!summary.hasTelemetry) {
    return (
      <>
        <p className="net-hover-empty">
          {hostLabel === undefined
            ? "Awaiting network fetch telemetry from hosts."
            : `No network fetch telemetry reported by ${hostLabel}.`}
        </p>
        <p className="net-hover-hint">
          Runner agents report per-resource download rates automatically when /var/log/nginx or
          /run/forge/net-fetch.json is mounted.
        </p>
      </>
    );
  }
  const useBytes = scope === "window";
  const view = useBytes ? summary.window : summary.live;
  const cacheShare = useBytes
    ? cacheShareText(view.totalRxBytes, view.totalCachedBytes)
    : cacheShareText(view.totalRxBps, view.totalCachedBps);
  const shown = view.items.slice(0, TOP_DIALOG_LIMIT);
  const max = maxPrimary(shown, useBytes);
  return (
    <>
      <div className="net-popover-stats">
        <Stat
          label="WAN fetch"
          value={useBytes ? bytes(view.totalRxBytes) : rate(view.totalRxBps)}
          detail={useBytes ? `Last ${windowLabel}` : "Origin"}
        />
        <Stat
          label="Local cache"
          value={useBytes ? bytes(view.totalCachedBytes) : rate(view.totalCachedBps)}
          detail={cacheShare ?? "No cache hits"}
        />
        <Stat
          label="Resources"
          value={String(view.items.length)}
          detail={useBytes ? "Observed" : "Active"}
        />
      </div>
      {shown.length === 0 ? (
        <p className="net-hover-empty">
          {useBytes
            ? `No tracked downloads in the last ${windowLabel}.`
            : "No active downloads in the last 30s. Switch to Window to inspect earlier spikes."}
        </p>
      ) : (
        <ol className="net-dl-list net-dl-list-full">
          {shown.map((item, index) => (
            <DialogRow
              key={item.resource}
              item={item}
              rank={index + 1}
              maxPrimary={max}
              useBytes={useBytes}
            />
          ))}
        </ol>
      )}
    </>
  );
}

function HostFilters(props: DialogProps): ReactElement {
  const { hostFilters, hostId } = props;
  const chip = (id: string | undefined, label: string, colorVar?: string): ReactElement => (
    <button
      key={id ?? ""}
      type="button"
      className="net-host-filter-btn"
      aria-pressed={hostId === id}
      onClick={() => {
        props.onHost(id);
      }}
    >
      {colorVar !== undefined && <HostDot colorVar={colorVar} />}
      <span>{label}</span>
    </button>
  );
  return (
    <div
      className="net-host-filter"
      role="group"
      aria-label="Filter downloads by host"
      hidden={hostFilters === null}
    >
      {hostFilters !== null && (
        <>
          {chip(undefined, "All hosts")}
          {hostFilters.map((host) => chip(host.id, host.label, host.colorVar))}
        </>
      )}
    </div>
  );
}

export function Dialog(props: DialogProps): ReactElement {
  const { scope } = props;
  return (
    <>
      <div className="net-popover-header">
        <h3 id={DIALOG_TITLE_ID}>Network downloads</h3>
        <button
          // The `autofocus` attribute is what a popover reads when it opens; React's
          // `autoFocus` prop only focuses on mount.
          ref={(node) => {
            node?.setAttribute("autofocus", "");
          }}
          type="button"
          className="admin-details-button"
          aria-label="Close network downloads"
          popoverTarget={DIALOG_ID}
          popoverTargetAction="hide"
        >
          Close
        </button>
      </div>
      <div className="net-popover-toolbar">
        <div className="segmented net-scope-segmented" role="group" aria-label="Download scope">
          <button
            type="button"
            aria-pressed={scope === "live"}
            onClick={() => {
              props.onScope("live");
            }}
          >
            Live
          </button>
          <button
            type="button"
            aria-pressed={scope === "window"}
            onClick={() => {
              props.onScope("window");
            }}
          >
            {`Window (${props.windowLabel})`}
          </button>
        </div>
        <HostFilters {...props} />
      </div>
      <div className="net-popover-body">
        <Body {...props} />
      </div>
      <p className="net-popover-foot">
        Observed from host download cache logs and fetch snapshots. Physical NIC throughput also
        includes unproxied traffic.
      </p>
    </>
  );
}
