import type { CSSProperties, ReactElement } from "react";

import type { RuntimeBand, RuntimeMetricView } from "../../git-ops-view";
import { cn } from "../cn";
import { styles } from "./styles";

/** The band sets `--runtime-fill`, which colors the bar and the status tag. */
const RUNTIME_BAND_CLASS: Readonly<Record<RuntimeBand, string>> = {
  normal: "[--runtime-fill:var(--series-2)]",
  elevated: "[--runtime-fill:var(--series-1)]",
  over_typical: "[--runtime-fill:var(--series-3)]",
  over_p95: "[--runtime-fill:var(--warning)]",
  no_baseline: "",
};

/** Elapsed time plotted against the job's recent p50 and p95 durations. */
function RuntimeTrack(props: {
  readonly view: RuntimeMetricView;
  readonly fillPct: number;
  readonly p50Pct: number;
}): ReactElement {
  const { view, fillPct, p50Pct } = props;
  const p95Pct = view.p95Pct;
  const style: CSSProperties = {
    "--fill-pct": `${String(fillPct)}%`,
    "--p50-pct": `${String(p50Pct)}%`,
    ...(p95Pct === null
      ? {}
      : {
          "--p95-pct": `${String(p95Pct)}%`,
          "--p95-width": `${String(Math.max(0, p95Pct - p50Pct))}%`,
        }),
  };
  return (
    <span className={styles.runtimeTrack} role="img" aria-label={view.ariaLabel} style={style}>
      {p95Pct !== null && <span className={styles.runtimeP95Band} />}
      <span className={styles.runtimeFill} />
      <span className={`${styles.markerP50} ops-baseline`} data-ops="marker-p50" />
      {p95Pct !== null && <span className={styles.markerP95} data-ops="marker-p95" />}
    </span>
  );
}

function RuntimeMeta({ view }: { readonly view: RuntimeMetricView }): ReactElement | null {
  if (view.baselineText === null && view.eta === null) return null;
  return (
    <span
      className={cn(styles.runtimeMeta, view.band === "no_baseline" && "opacity-85")}
      data-ops="runtime-meta"
    >
      {view.baselineText}
      {view.eta !== null && (
        <>
          {view.baselineText !== null && " · "}
          <span
            className={view.eta.tone === "overdue" ? styles.etaOverdue : styles.eta}
            title={view.eta.tooltip}
          >
            {view.eta.text}
          </span>
        </>
      )}
    </span>
  );
}

export function RuntimeCell(props: {
  readonly view: RuntimeMetricView;
  readonly queued: boolean;
}): ReactElement {
  const { view, queued } = props;
  const showTrack = !queued && view.scaleMaxS !== null;
  return (
    <div className={cn(styles.runtime, RUNTIME_BAND_CLASS[view.band])} title={view.tooltip}>
      <div className={styles.runtimeMain}>
        <span className={styles.runtimeValue}>
          {queued ? `${view.primaryText} waiting` : view.primaryText}
        </span>
        {showTrack && view.fillPct !== null && view.p50Pct !== null && (
          <RuntimeTrack view={view} fillPct={view.fillPct} p50Pct={view.p50Pct} />
        )}
        {!queued && view.statusTag !== null && (
          <span className={styles.runtimeTag}>{view.statusTag}</span>
        )}
      </div>
      <RuntimeMeta view={view} />
    </div>
  );
}
