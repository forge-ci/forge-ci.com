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
        <p className="net-hover-empty">
          {scopedHost === undefined
            ? "Awaiting network fetch telemetry from hosts."
            : `No network fetch telemetry reported by ${scopedHost.label}.`}
        </p>
        <p className="net-hover-hint">
          Mount /var/log/nginx or /run/forge/net-fetch.json on runner agents.
        </p>
      </>
    );
  }
  if (hoverItems.length === 0) {
    return (
      <>
        <p className="net-hover-empty">
          {scopedHost === undefined
            ? `No tracked downloads in the last ${windowLabel}.`
            : `No tracked downloads on ${scopedHost.label} in the last ${windowLabel}.`}
        </p>
        <div className="net-hover-foot">Click to inspect full breakdown</div>
      </>
    );
  }
  const useBytes = hoverMode === "window";
  const top = hoverItems.slice(0, TOP_HOVER_LIMIT);
  const max = maxPrimary(top, useBytes);
  const extra = hoverItems.length - top.length;
  return (
    <>
      <ol className="net-dl-list">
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
      <div className="net-hover-foot">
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
      <div className="net-hover-head">
        <span className="net-hover-title-wrap">
          {scopedHost !== undefined && (
            <>
              <HostDot colorVar={scopedHost.colorVar} />
              <span className="net-hover-host">{scopedHost.label}</span>
            </>
          )}
          <span className="net-hover-title">
            {scopedHost === undefined ? "Top 3 downloads" : "Top 3"}
          </span>
        </span>
        <span className="net-hover-scope">
          {scopeLabel(props.summary.hoverMode, props.windowLabel)}
        </span>
      </div>
      <Body {...props} />
    </>
  );
}
