// Host card section: Btrfs shared and exclusive space per layer.
import type { ReactElement } from "react";

import { binaryBytes } from "../../format";
import type { BtrfsLayerAccounting } from "../../host-telemetry";
import { formatRelativeAge } from "../../time";
import { btrfsRows, formatNullableBytes, type BtrfsRow } from "./telemetry-model";
import { TelemetryPill } from "./telemetry-pill";

function summaryStats(
  accounting: BtrfsLayerAccounting,
): (readonly [string, string, (string | undefined)?])[] {
  const { summary, filesystem } = accounting;
  const stats: (readonly [string, string, (string | undefined)?])[] = [
    ["Exclusive", formatNullableBytes(summary.exclusive_bytes)],
    ["Shared", formatNullableBytes(summary.shared_bytes)],
    ["Free", binaryBytes(summary.free_bytes), `of ${binaryBytes(filesystem.total_bytes)}`],
  ];
  if (summary.cache_budget_bytes !== null) {
    stats.push([
      "Budget",
      binaryBytes(summary.cache_budget_bytes),
      summary.total_bytes === null ? undefined : `${binaryBytes(summary.total_bytes)} tracked`,
    ]);
  }
  return stats;
}

function LayerRow({ row }: { readonly row: BtrfsRow }): ReactElement {
  return (
    <tr>
      <th scope="row">
        <span className="btrfs-layer-name">{row.name}</span>
        {row.source !== "btrfs" && <span className="btrfs-source-tag">{row.source}</span>}
      </th>
      <td className="telemetry-num">{row.exclusive}</td>
      <td className="telemetry-num">{row.shared}</td>
      <td className="btrfs-bar-cell">
        <div className="btrfs-bar-track" title={row.title}>
          {row.exclusivePct > 0 && (
            <span
              className="btrfs-bar-seg btrfs-bar-exclusive"
              style={{ width: `${row.exclusivePct.toFixed(1)}%` }}
            />
          )}
          {row.sharedPct > 0 && (
            <span
              className="btrfs-bar-seg btrfs-bar-shared"
              style={{ width: `${row.sharedPct.toFixed(1)}%` }}
            />
          )}
        </div>
      </td>
    </tr>
  );
}

function LayerTable({ rows }: { readonly rows: readonly BtrfsRow[] }): ReactElement {
  return (
    <>
      <div className="btrfs-legend">
        <span className="btrfs-legend-item">
          <span className="btrfs-swatch btrfs-swatch-exclusive" />
          <span>Exclusive</span>
        </span>
        <span className="btrfs-legend-item">
          <span className="btrfs-swatch btrfs-swatch-shared" />
          <span>Shared</span>
        </span>
      </div>
      <table className="btrfs-table">
        <thead>
          <tr>
            {["Layer", "Exclusive", "Shared", "Split"].map((column) => (
              <th key={column} scope="col">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <LayerRow key={row.name} row={row} />
          ))}
        </tbody>
      </table>
    </>
  );
}

export function BtrfsLayersSection(props: {
  readonly accounting: BtrfsLayerAccounting;
  readonly now: number;
}): ReactElement {
  const { accounting, now } = props;
  const { summary } = accounting;
  const rows = btrfsRows(accounting.layers);
  return (
    <section className="host-telemetry host-telemetry-btrfs" data-telemetry="btrfs-layers">
      <div className="host-telemetry-head">
        <div className="host-telemetry-title-group">
          <h3 className="host-telemetry-title">Btrfs layers</h3>
          <code className="host-telemetry-path">{accounting.filesystem.path}</code>
          <span className="host-telemetry-age">
            {formatRelativeAge(now - accounting.observed_at)}
          </span>
        </div>
        {summary.over_budget ? (
          <TelemetryPill pill={{ tone: "error", icon: "▲", label: "Over budget" }} />
        ) : (
          summary.cache_budget_bytes !== null && (
            <TelemetryPill pill={{ tone: "ok", icon: "●", label: "Within budget" }} />
          )
        )}
      </div>
      <dl className="telemetry-kv">
        {summaryStats(accounting).map(([label, value, sub]) => (
          <div key={label}>
            <dt className="tile-label">{label}</dt>
            <dd className="telemetry-kv-val">{value}</dd>
            {sub !== undefined && <div className="telemetry-kv-sub">{sub}</div>}
          </div>
        ))}
      </dl>
      {rows.length > 0 && <LayerTable rows={rows} />}
    </section>
  );
}
