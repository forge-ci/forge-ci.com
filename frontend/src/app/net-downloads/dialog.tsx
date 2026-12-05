// Contents of the pinned Network downloads dialog: scope, host filter, totals and the list.
import type { ReactElement } from "react";

import { bytes, rate } from "../../format";
import { cacheShareText, type NetworkDownloadsSummary } from "../../net-downloads";
import { SEGMENTED, SMALL_BUTTON, TILE_LABEL } from "../ui/dashboard";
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
    <div>
      <div className={TILE_LABEL}>{props.label}</div>
      <div
        className="text-[18px] font-semibold text-ink tabular-nums compact:text-[15px]"
        data-net="popover-stat-value"
      >
        {props.value}
      </div>
      <div
        className="text-[12px] whitespace-nowrap text-ink-secondary compact:text-[11px]"
        data-net="popover-stat-detail"
      >
        {props.detail}
      </div>
    </div>
  );
}

function Body({ summary, scope, windowLabel, hostLabel }: DialogProps): ReactElement {
  if (!summary.hasTelemetry) {
    return (
      <>
        <p className="mx-0 mt-1 mb-0 text-[12.5px] text-ink-secondary" data-net="hover-empty">
          {hostLabel === undefined
            ? "Awaiting network fetch telemetry from hosts."
            : `No network fetch telemetry reported by ${hostLabel}.`}
        </p>
        <p className="mx-0 mt-1 mb-0 text-[11.5px] text-ink-secondary">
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
      <div className="mb-3.5 grid grid-cols-[repeat(3,minmax(0,1fr))] gap-2.5 rounded-lg border border-line bg-page px-3 py-2.5 compact:gap-2 compact:px-2.5 compact:py-2">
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
        <p className="mx-0 mt-1 mb-0 text-[12.5px] text-ink-secondary" data-net="hover-empty">
          {useBytes
            ? `No tracked downloads in the last ${windowLabel}.`
            : "No active downloads in the last 30s. Switch to Window to inspect earlier spikes."}
        </p>
      ) : (
        <ol className="m-0 flex list-none flex-col gap-2.5 p-0">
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

/** One side of the Live / Window switch. */
const SCOPE =
  "cursor-pointer border-0 bg-transparent px-2.5 py-[3px] font-[family-name:inherit] text-[12px] leading-[inherit] text-ink-secondary not-first:border-l not-first:border-line focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-series-1 aria-pressed:bg-surface-hover aria-pressed:font-semibold aria-pressed:text-ink";

function HostFilters(props: DialogProps): ReactElement {
  const { hostFilters, hostId } = props;
  const chip = (id: string | undefined, label: string, colorVar?: string): ReactElement => (
    <button
      key={id ?? ""}
      type="button"
      className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-line bg-page px-2.5 py-[3px] font-[family-name:inherit] text-[12px] leading-[inherit] font-medium text-ink-secondary aria-pressed:border-line-strong aria-pressed:bg-surface-hover aria-pressed:font-semibold aria-pressed:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-series-1"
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
      className="flex flex-wrap gap-1.5"
      data-net="host-filter"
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
      <div className="mb-2.5 flex flex-none items-center justify-between gap-3">
        <h3 id={DIALOG_TITLE_ID} className="m-0 text-[15px] font-semibold">
          Network downloads
        </h3>
        <button
          // The `autofocus` attribute is what a popover reads when it opens; React's
          // `autoFocus` prop only focuses on mount.
          ref={(node) => {
            node?.setAttribute("autofocus", "");
          }}
          type="button"
          className={SMALL_BUTTON}
          aria-label="Close network downloads"
          popoverTarget={DIALOG_ID}
          popoverTargetAction="hide"
        >
          Close
        </button>
      </div>
      <div className="mb-3 flex flex-none flex-wrap items-center justify-between gap-x-2.5 gap-y-2">
        <div className={SEGMENTED} role="group" aria-label="Download scope">
          <button
            type="button"
            className={SCOPE}
            aria-pressed={scope === "live"}
            onClick={() => {
              props.onScope("live");
            }}
          >
            Live
          </button>
          <button
            type="button"
            className={SCOPE}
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
      <div className="min-h-0 flex-auto overflow-y-auto pb-3">
        <Body {...props} />
      </div>
      <p className="m-0 flex-none border-t border-line pt-2.5 text-[11.5px] text-ink-secondary">
        Observed from host download cache logs and fetch snapshots. Physical NIC throughput also
        includes unproxied traffic.
      </p>
    </>
  );
}
