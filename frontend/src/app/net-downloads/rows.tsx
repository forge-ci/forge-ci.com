// One download per row: rank, resource, cache share, amount and a per-host stacked bar.
import type { ReactElement } from "react";

import { bytes, rate } from "../../format";
import {
  type AggregatedDownload,
  cacheShareText,
  primaryMetric,
  sourceLabel,
} from "../../net-downloads";
import { cn } from "../cn";

/** Rows ranked this high are emphasized in the dialog, and are all the hover card shows. */
export const TOP_HOVER_LIMIT = 3;

export function HostDot({ colorVar }: { readonly colorVar: string }): ReactElement {
  return (
    <span
      className="inline-block size-1.5 flex-none rounded-full"
      data-net="host-dot"
      style={{ backgroundColor: `var(${colorVar})` }}
    />
  );
}

function primaryValue(item: AggregatedDownload, useBytes: boolean): string {
  if (useBytes) return item.rxBytes > 0 ? bytes(item.rxBytes) : bytes(item.cachedBytes);
  return item.rxBps > 0 ? rate(item.rxBps) : rate(item.cachedBps);
}

function cacheLabel(item: AggregatedDownload, useBytes: boolean): string | undefined {
  return useBytes
    ? cacheShareText(item.rxBytes, item.cachedBytes)
    : cacheShareText(item.rxBps, item.cachedBps);
}

interface RowProps {
  readonly item: AggregatedDownload;
  readonly rank: number;
  /** The largest amount in the list; bars are scaled against it. */
  readonly maxPrimary: number;
  /** Bytes over the window instead of the current rate. */
  readonly useBytes: boolean;
}

/** Bar as wide as the row's share of the largest row, split by host. */
function StackedBar({ item, maxPrimary, useBytes }: Omit<RowProps, "rank">): ReactElement {
  const total = primaryMetric(item, useBytes);
  const width = maxPrimary > 0 ? Math.max(4, Math.min(100, (100 * total) / maxPrimary)) : 0;
  const cacheOnly = useBytes ? item.rxBytes === 0 : item.rxBps === 0;
  const weight = (host: AggregatedDownload["hosts"][number]): number => {
    if (cacheOnly) return useBytes ? host.cachedBytes : host.cachedBps;
    return useBytes ? host.rxBytes : host.rxBps;
  };
  const segments = item.hosts
    .map((host) => ({ hostId: host.hostId, colorVar: host.colorVar, weight: weight(host) }))
    .filter((segment) => segment.weight > 0);
  return (
    <div className="h-[3px] w-full overflow-hidden rounded-full bg-grid" aria-hidden="true">
      <div
        className={cn(
          "flex h-full overflow-hidden rounded-full",
          cacheOnly ? "opacity-45" : "opacity-[0.88]",
        )}
        style={{ width: `${width.toFixed(1)}%` }}
      >
        {segments.length === 0 ? (
          <span
            className="block h-full"
            data-net="dl-bar-seg"
            style={{
              flex: "1 0 0%",
              backgroundColor: `var(${item.hosts[0]?.colorVar ?? "--series-1"})`,
            }}
          />
        ) : (
          segments.map((segment) => (
            <span
              key={segment.hostId}
              className="block h-full"
              data-net="dl-bar-seg"
              style={{
                flex: `${String(segment.weight)} 0 0%`,
                backgroundColor: `var(${segment.colorVar})`,
              }}
            />
          ))
        )}
      </div>
    </div>
  );
}

/** Compact row of the hover card. */
export function HoverRow(props: RowProps & { readonly showHostDots: boolean }): ReactElement {
  const { item, useBytes } = props;
  const cache = cacheLabel(item, useBytes);
  return (
    <li className="flex flex-col gap-1" data-net="dl-item">
      <div className="flex min-w-0 items-baseline justify-between gap-2.5">
        <div className="flex min-w-0 flex-auto items-center gap-1.5">
          <span className="inline-flex size-4 flex-none items-center justify-center text-[11px] font-semibold text-ink-secondary tabular-nums">
            {props.rank}
          </span>
          <span className="min-w-0 truncate text-[12.5px] font-medium text-ink" data-net="dl-name">
            {item.resource}
          </span>
          {props.showHostDots && (
            <span
              className="inline-flex flex-none items-center gap-[3px]"
              data-net="host-dots"
              aria-hidden="true"
            >
              {item.hosts.map((host) => (
                <HostDot key={host.hostId} colorVar={host.colorVar} />
              ))}
            </span>
          )}
        </div>
        <div className="inline-flex flex-none items-baseline justify-end gap-1.5 whitespace-nowrap">
          {cache !== undefined && (
            <span className="rounded border border-line bg-page px-[5px] text-[10.5px] font-medium text-ink-secondary tabular-nums">
              {cache}
            </span>
          )}
          {cache === undefined && useBytes && item.peakRxBps > 0 && (
            <span className="text-[11px] text-ink-secondary tabular-nums">{`peak ${rate(item.peakRxBps)}`}</span>
          )}
          <strong
            className="min-w-[66px] text-right text-[12.5px] font-semibold text-ink tabular-nums compact:min-w-[60px]"
            data-net="dl-value"
          >
            {primaryValue(item, useBytes)}
          </strong>
        </div>
      </div>
      <StackedBar item={item} maxPrimary={props.maxPrimary} useBytes={useBytes} />
    </li>
  );
}

function hostAmount(host: AggregatedDownload["hosts"][number], useBytes: boolean): string {
  if (useBytes) return host.rxBytes > 0 ? bytes(host.rxBytes) : `${bytes(host.cachedBytes)} cache`;
  return host.rxBps > 0 ? rate(host.rxBps) : `${rate(host.cachedBps)} cache`;
}

/** Row of the dialog: adds the source, each host's amount, the peak rate and request count. */
export function DialogRow(props: RowProps): ReactElement {
  const { item, rank, useBytes } = props;
  const top = rank <= TOP_HOVER_LIMIT;
  const cache = cacheLabel(item, useBytes);
  const source = sourceLabel(item.source);
  return (
    <li className="flex flex-col gap-1" data-net="dl-item" data-top={top ? "" : undefined}>
      <div className="flex min-w-0 items-baseline justify-between gap-2.5">
        <div className="flex min-w-0 flex-auto items-center gap-1.5">
          <span
            className={cn(
              "inline-flex size-4 flex-none items-center justify-center text-[11px] font-semibold tabular-nums",
              top ? "rounded bg-grid text-ink" : "text-ink-secondary",
            )}
          >
            {rank}
          </span>
          <span className="min-w-0 truncate text-[12.5px] font-medium text-ink" data-net="dl-name">
            {item.resource}
          </span>
        </div>
        <div className="inline-flex flex-none items-baseline justify-end gap-1.5 whitespace-nowrap">
          {cache !== undefined && (
            <span className="rounded border border-line bg-page px-[5px] text-[10.5px] font-medium text-ink-secondary tabular-nums compact:px-1 compact:text-[10px]">
              {cache}
            </span>
          )}
          <strong
            className="min-w-[66px] text-right text-[12.5px] font-semibold text-ink tabular-nums compact:min-w-[60px]"
            data-net="dl-value"
          >
            {primaryValue(item, useBytes)}
          </strong>
        </div>
      </div>
      <StackedBar item={item} maxPrimary={props.maxPrimary} useBytes={useBytes} />
      <div
        className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11.5px] text-ink-secondary tabular-nums"
        data-net="dl-sub"
      >
        {source !== undefined && (
          <span className="flex-none rounded border border-line bg-page px-[5px] text-[10.5px] leading-[1.5] font-medium text-ink-secondary">
            {source}
          </span>
        )}
        {item.hosts.map((host) => (
          <span key={host.hostId} className="inline-flex items-center gap-[5px]">
            <HostDot colorVar={host.colorVar} />
            <span>{`${host.label} ${hostAmount(host, useBytes)}`}</span>
          </span>
        ))}
        {useBytes && item.peakRxBps > 0 && (
          <span className="text-ink-secondary">{`Peak ${rate(item.peakRxBps)}`}</span>
        )}
        {item.requests > 0 && (
          <span className="text-ink-secondary">
            {`${String(item.requests)} ${item.requests === 1 ? "req" : "reqs"}`}
          </span>
        )}
      </div>
    </li>
  );
}

/** The largest amount among `items`. */
export function maxPrimary(items: readonly AggregatedDownload[], useBytes: boolean): number {
  return items.reduce((max, item) => Math.max(max, primaryMetric(item, useBytes)), 0);
}
