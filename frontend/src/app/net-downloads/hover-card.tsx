// The Top 3 downloads card shown while the pointer rests on the chart heading or a host.
import type { ReactElement } from "react";

import type { HoverDownloadMode, NetworkDownloadsSummary } from "../../net-downloads";
import { HostDot, HoverRow, maxPrimary, TOP_HOVER_LIMIT } from "./rows";

export interface ScopedHost {
  readonly label: string;
  readonly colorVar: string;
}

export interface HoverCardProps {
  readonly summary: NetworkDownloadsSummary;
  /** The chart window in words, such as "15 min". */
  readonly windowLabel: string;
  /** Set when the card shows one host instead of the fleet. */
  readonly scopedHost: ScopedHost | undefined;
}

function scopeLabel(mode: HoverDownloadMode, windowLabel: string): string {
  switch (mode) {
    case "live":
      return "Live · now";
    case "recent":
      return "Live · 30s";
    case "window":
      return `Quiet now · ${windowLabel}`;
    case "idle":
      return `Last ${windowLabel}`;
    case "unavailable":
      return "No telemetry";
  }
}

function Body({ summary, windowLabel, scopedHost }: HoverCardProps): ReactElement {
  const { hoverMode, hoverItems } = summary;
  if (hoverMode === "unavailable") {
    return (
      <>
        <p className="mx-0 mt-1 mb-0 text-[12.5px] text-ink-secondary" data-net="hover-empty">
          {scopedHost === undefined
            ? "Awaiting network fetch telemetry from hosts."
            : `No network fetch telemetry reported by ${scopedHost.label}.`}
        </p>
        <p className="mx-0 mt-1 mb-0 text-[11.5px] text-ink-secondary">
          Mount /var/log/nginx or /run/forge/net-fetch.json on runner agents.
        </p>
      </>
    );
  }
  if (hoverItems.length === 0) {
    return (
      <>
        <p className="mx-0 mt-1 mb-0 text-[12.5px] text-ink-secondary" data-net="hover-empty">
          {scopedHost === undefined
            ? `No tracked downloads in the last ${windowLabel}.`
            : `No tracked downloads on ${scopedHost.label} in the last ${windowLabel}.`}
        </p>
        <div
          className="mt-2 border-t border-line pt-1.5 text-[11px] text-ink-secondary"
          data-net="hover-foot"
        >
          Click to inspect full breakdown
        </div>
      </>
    );
  }
  const useBytes = hoverMode === "window";
  const top = hoverItems.slice(0, TOP_HOVER_LIMIT);
  const max = maxPrimary(top, useBytes);
  const extra = hoverItems.length - top.length;
  return (
    <>
      <ol className="m-0 flex list-none flex-col gap-2 p-0">
        {top.map((item, index) => (
          <HoverRow
            key={item.resource}
            item={item}
            rank={index + 1}
            maxPrimary={max}
            useBytes={useBytes}
            showHostDots={scopedHost === undefined}
          />
        ))}
      </ol>
      <div
        className="mt-2 border-t border-line pt-1.5 text-[11px] text-ink-secondary"
        data-net="hover-foot"
      >
        {extra > 0
          ? `+${String(extra)} more · Click for full breakdown`
          : "Click to pin & inspect breakdown"}
      </div>
    </>
  );
}

export function HoverCard(props: HoverCardProps): ReactElement {
  const { scopedHost } = props;
  return (
    <>
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {scopedHost !== undefined && (
            <>
              <HostDot colorVar={scopedHost.colorVar} />
              <span className="truncate text-[12px] font-semibold text-ink" data-net="hover-host">
                {scopedHost.label}
              </span>
            </>
          )}
          <span
            className="text-[11px] font-semibold tracking-[0.04em] text-ink-secondary uppercase"
            data-net="hover-title"
          >
            {scopedHost === undefined ? "Top 3 downloads" : "Top 3"}
          </span>
        </span>
        <span
          className="rounded-full border border-line bg-page px-[7px] py-px text-[11px] font-medium text-ink-secondary tabular-nums"
          data-net="hover-scope"
        >
          {scopeLabel(props.summary.hoverMode, props.windowLabel)}
        </span>
      </div>
      <Body {...props} />
    </>
  );
}
