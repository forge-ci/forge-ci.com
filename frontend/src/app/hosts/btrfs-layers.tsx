// Host card section: Btrfs shared and exclusive space per layer.
import type { ReactElement } from "react";

import { binaryBytes } from "../../format";
import type { BtrfsLayerAccounting } from "../../host-telemetry";
import { formatRelativeAge } from "../../time";
import { CODE, TILE_LABEL } from "../ui/dashboard";
import { btrfsRows, formatNullableBytes, type BtrfsRow } from "./telemetry-model";
import { TelemetryPill } from "./telemetry-pill";
import { AGE, HEAD, KV, KV_SUB, KV_VALUE, SECTION, TITLE, TITLE_GROUP } from "./telemetry-ui";

// Every cell of the layer table has a rule under it; the first and last have no outer padding.
const CELL = "border-b border-grid py-1 align-middle";
const NUMBER = `${CELL} px-1.5 text-right whitespace-nowrap text-ink-secondary`;
const SEGMENT = "block h-full";
const LEGEND_ITEM = "inline-flex items-center gap-[5px]";
const SWATCH = "inline-block size-[9px] rounded-[2px]";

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
      <th scope="row" className={`${CELL} pr-1.5 pl-0 text-left font-medium`}>
        <span className="text-ink">{row.name}</span>
        {row.source !== "btrfs" && (
          <span className="ml-1.5 text-[10.5px] text-ink-muted">{row.source}</span>
        )}
      </th>
      <td className={NUMBER}>{row.exclusive}</td>
      <td className={NUMBER}>{row.shared}</td>
      <td className={`${CELL} w-[34%] min-w-[72px] pr-0 pl-1.5`}>
        <div className="flex h-[7px] w-full overflow-hidden rounded-full bg-grid" title={row.title}>
          {row.exclusivePct > 0 && (
            <span
              className={`${SEGMENT} bg-series-1`}
              data-segment="exclusive"
              style={{ width: `${row.exclusivePct.toFixed(1)}%` }}
            />
          )}
          {row.sharedPct > 0 && (
            <span
              className={`${SEGMENT} bg-series-2`}
              data-segment="shared"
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
      <div className="mt-2.5 flex items-center gap-3 text-[11.5px] text-ink-secondary">
        <span className={LEGEND_ITEM}>
          <span className={`${SWATCH} bg-series-1`} />
          <span>Exclusive</span>
        </span>
        <span className={LEGEND_ITEM}>
          <span className={`${SWATCH} bg-series-2`} />
          <span>Shared</span>
        </span>
      </div>
      <table className="mt-1.5 w-full border-collapse text-[12px] tabular-nums">
        <thead>
          <tr>
            {["Layer", "Exclusive", "Shared", "Split"].map((column) => (
              <th
                key={column}
                scope="col"
                className={`${CELL} px-1.5 text-right text-[11px] font-medium text-ink-muted first:pl-0 first:text-left last:pr-0`}
              >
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
    <section className={SECTION} data-telemetry="btrfs-layers">
      <div className={HEAD}>
        <div className={TITLE_GROUP}>
          <h3 className={TITLE}>Btrfs layers</h3>
          <code
            className={`${CODE} rounded border border-line bg-page px-[5px] py-px text-[11.5px] text-ink-secondary`}
          >
            {accounting.filesystem.path}
          </code>
          <span className={AGE}>{formatRelativeAge(now - accounting.observed_at)}</span>
        </div>
        {summary.over_budget ? (
          <TelemetryPill pill={{ tone: "error", icon: "▲", label: "Over budget" }} />
        ) : (
          summary.cache_budget_bytes !== null && (
            <TelemetryPill pill={{ tone: "ok", icon: "●", label: "Within budget" }} />
          )
        )}
      </div>
      <dl className={KV}>
        {summaryStats(accounting).map(([label, value, sub]) => (
          <div key={label}>
            <dt className={TILE_LABEL}>{label}</dt>
            <dd className={KV_VALUE}>{value}</dd>
            {sub !== undefined && <div className={KV_SUB}>{sub}</div>}
          </div>
        ))}
      </dl>
      {rows.length > 0 && <LayerTable rows={rows} />}
    </section>
  );
}
