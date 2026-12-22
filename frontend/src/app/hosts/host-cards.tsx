// The Hosts tab: one card per host, and the same latest values as table rows.
import type { ReactElement } from "react";

import { hardwareDetail, hardwareSummary, type Hardware } from "../../hardware";
import { formatOperatingHoursBadge, isNon24x7 } from "../../operating-hours";
import { seriesSlot } from "../../series-color";
import {
  CARD,
  CARD_HEAD,
  EMPTY,
  H2,
  HARDWARE,
  HARDWARE_MISSING,
  LINE_KEY,
  PILL,
  STATUS_ICON,
  TILE_DETAIL,
  TILE_LABEL,
  TILE_VALUE,
  TILES,
} from "../ui/dashboard";
import { hostStatus, hostTiles, TABLE_COLUMNS, tableCells, type HostView } from "./model";
import { HostTelemetry } from "./telemetry";

const STATUS_ICONS = { live: "●", stale: "▲", none: "○" } as const;
const CELL = "border-b border-grid px-2 py-1.5 whitespace-nowrap";
const HEAD_CELL = `${CELL} font-medium text-ink-secondary first:text-left not-first:text-right`;

/** One-line machine summary; the full model strings and disk roles show on hover. */
function HardwareLines({ hardware }: { readonly hardware: Hardware | undefined }): ReactElement {
  if (hardware === undefined) {
    return (
      <p className={HARDWARE_MISSING} data-ui="hardware" data-missing="">
        Hardware not reported yet
      </p>
    );
  }
  const detail = hardwareDetail(hardware);
  return (
    <>
      <p className={HARDWARE} data-ui="hardware" title={detail.join("\n")}>
        {hardwareSummary(hardware)}
      </p>
      <ul className="mx-0 -mt-1.5 mb-3 list-disc pl-[18px] text-[12px] text-ink-secondary">
        {detail.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </>
  );
}

function Tiles({ host }: { readonly host: HostView }): ReactElement {
  return (
    <div className={TILES} data-ui="tiles">
      {host.latest === undefined ? (
        <p className={EMPTY}>Waiting for the first sample from this host&apos;s agent.</p>
      ) : (
        hostTiles(host.latest, host.telemetry.power).map((tile) => (
          <div key={tile.label} data-ui="tile">
            <div className={TILE_LABEL}>{tile.label}</div>
            <div className={TILE_VALUE}>{tile.value}</div>
            {tile.detail !== undefined && <div className={TILE_DETAIL}>{tile.detail}</div>}
          </div>
        ))
      )}
    </div>
  );
}

function HostCard(props: {
  readonly host: HostView;
  /** 1-based chart series number; it picks the color of the key next to the name. */
  readonly series: number;
  readonly now: number;
}): ReactElement {
  const { host, now } = props;
  const status = hostStatus(host.latest, now, host.operatingHours);
  const hoursBadge = formatOperatingHoursBadge(host.operatingHours);
  return (
    <article className={CARD} data-ui="card">
      <div className={CARD_HEAD}>
        <h2 className={H2}>
          <span
            className={LINE_KEY}
            style={{ backgroundColor: `var(--series-${String(props.series)})` }}
          />
          <span>{host.info.label}</span>
        </h2>
        <span className={PILL} data-ui="status" data-status={status.kind}>
          <span className={STATUS_ICON[status.kind]}>{STATUS_ICONS[status.kind]}</span>
          <span>{status.text}</span>
        </span>
      </div>
      <p className="mx-0 mt-1 mb-3 text-[12px] text-ink-secondary">{`${host.info.role} · ${host.info.location}`}</p>
      {isNon24x7(host.operatingHours) && hoursBadge !== null && (
        <p className="mx-0 -mt-2 mb-3 text-[12px] text-ink-secondary" data-ui="operating-hours">
          {`Operating hours: ${hoursBadge}`}
        </p>
      )}
      <HardwareLines hardware={host.hardware} />
      <Tiles host={host} />
      <HostTelemetry telemetry={host.telemetry} now={now} />
    </article>
  );
}

export interface HostsProps {
  readonly hosts: readonly HostView[];
  /** Server time in seconds. */
  readonly now: number;
}

export function HostCards({ hosts, now }: HostsProps): ReactElement {
  return (
    <>
      {hosts.map((host, index) => (
        <HostCard key={host.info.id} host={host} series={seriesSlot(index)} now={now} />
      ))}
    </>
  );
}

/**
 * The latest values per host. Ten columns do not fit a phone, so the table
 * scrolls sideways inside its card; the region is focusable for keyboard users.
 */
export function HostTable({ hosts, now }: HostsProps): ReactElement {
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region must be reachable by keyboard
    <div className="overflow-x-auto" role="region" aria-label="Latest values per host" tabIndex={0}>
      <table className="mt-3 w-full border-collapse text-[13px] tabular-nums">
        <thead>
          <tr>
            {TABLE_COLUMNS.map((column) => (
              <th key={column} className={HEAD_CELL}>
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {hosts.map((host) => (
            <tr key={host.info.id}>
              <th className={`${CELL} text-left`}>{host.info.label}</th>
              {tableCells(host.latest, now).map((cell, column) => (
                <td key={TABLE_COLUMNS[column + 1]} className={`${CELL} text-right`}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The Hosts tab: a card per host, and the same values as a table. */
export function HostsPanel(props: HostsProps): ReactElement {
  return (
    <>
      <h2 className={H2}>Runner fleet</h2>
      <section className="mb-5 grid grid-cols-[repeat(auto-fit,minmax(360px,1fr))] gap-4 compact:grid-cols-[1fr]">
        <HostCards {...props} />
      </section>
      <details
        className="mt-5 rounded-[10px] border border-line bg-surface px-4 py-3"
        data-ui="table-view"
      >
        <summary className="cursor-pointer text-ink-secondary">Latest values as a table</summary>
        <div>
          <HostTable {...props} />
        </div>
      </details>
    </>
  );
}
