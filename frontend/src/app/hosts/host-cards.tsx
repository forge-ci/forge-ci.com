// The Hosts tab: one card per host, and the same latest values as table rows.
import type { ReactElement } from "react";

import { hardwareDetail, hardwareSummary, type Hardware } from "../../hardware";
import { hostStatus, hostTiles, TABLE_COLUMNS, tableCells, type HostView } from "./model";
import { HostTelemetry } from "./telemetry";

const STATUS_ICONS = { live: "●", stale: "▲", none: "○" } as const;

/** One-line machine summary; the full model strings and disk roles show on hover. */
function HardwareLines({ hardware }: { readonly hardware: Hardware | undefined }): ReactElement {
  if (hardware === undefined) {
    return <p className="host-hw host-hw-missing">Hardware not reported yet</p>;
  }
  const detail = hardwareDetail(hardware);
  return (
    <>
      <p className="host-hw" title={detail.join("\n")}>
        {hardwareSummary(hardware)}
      </p>
      <ul className="host-hw-detail">
        {detail.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </>
  );
}

function Tiles({ host }: { readonly host: HostView }): ReactElement {
  return (
    <div className="tiles">
      {host.latest === undefined ? (
        <p className="empty">Waiting for the first sample from this host&apos;s agent.</p>
      ) : (
        hostTiles(host.latest).map((tile) => (
          <div key={tile.label} className="tile">
            <div className="tile-label">{tile.label}</div>
            <div className="tile-value">{tile.value}</div>
            {tile.detail !== undefined && <div className="tile-detail">{tile.detail}</div>}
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
  const status = hostStatus(host.latest, now);
  return (
    <article className="host-card">
      <div className="host-head">
        <h2>
          <span
            className="line-key"
            style={{ backgroundColor: `var(--series-${String(props.series)})` }}
          />
          <span>{host.info.label}</span>
        </h2>
        <span className={`status status-${status.kind}`}>
          <span className="status-icon">{STATUS_ICONS[status.kind]}</span>
          <span>{status.text}</span>
        </span>
      </div>
      <p className="host-role">{`${host.info.role} · ${host.info.location}`}</p>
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
        <HostCard key={host.info.id} host={host} series={index + 1} now={now} />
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
      <table>
        <thead>
          <tr>
            {TABLE_COLUMNS.map((column) => (
              <th key={column}>{column}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {hosts.map((host) => (
            <tr key={host.info.id}>
              <th>{host.info.label}</th>
              {tableCells(host.latest, now).map((cell, column) => (
                <td key={TABLE_COLUMNS[column + 1]}>{cell}</td>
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
      <h2>Runner fleet</h2>
      <section className="hosts">
        <HostCards {...props} />
      </section>
      <details className="table-view">
        <summary>Latest values as a table</summary>
        <div>
          <HostTable {...props} />
        </div>
      </details>
    </>
  );
}
