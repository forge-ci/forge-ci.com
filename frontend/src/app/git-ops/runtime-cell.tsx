import type { CSSProperties, ReactElement } from "react";

import type { RuntimeBand, RuntimeMetricView } from "../../git-ops-view";
import styles from "../../git-ops.module.css";
import { cn } from "../cn";

const RUNTIME_BAND_CLASS: Readonly<Record<RuntimeBand, string>> = {
  normal: styles.opsRuntimeNormal,
  elevated: styles.opsRuntimeElevated,
  over_typical: styles.opsRuntimeOverTypical,
  over_p95: styles.opsRuntimeOverP95,
  no_baseline: styles.opsRuntimeNoBaseline,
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
    <span className={styles.opsRuntimeTrack} role="img" aria-label={view.ariaLabel} style={style}>
      {p95Pct !== null && <span className={styles.opsRuntimeP95Band} />}
      <span className={styles.opsRuntimeFill} />
      <span className={`${styles.opsRuntimeMarker} ${styles.opsMarkerP50} ops-baseline`} />
      {p95Pct !== null && <span className={`${styles.opsRuntimeMarker} ${styles.opsMarkerP95}`} />}
    </span>
  );
}

function RuntimeMeta({ view }: { readonly view: RuntimeMetricView }): ReactElement | null {
  if (view.baselineText === null && view.eta === null) return null;
  return (
    <span className={styles.opsRuntimeMeta}>
      {view.baselineText}
      {view.eta !== null && (
        <>
          {view.baselineText !== null && " · "}
          <span
            className={cn(
              styles.opsRuntimeEta,
              view.eta.tone === "overdue" && styles.opsEtaOverdue,
            )}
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
    <div className={`${styles.opsRuntime} ${RUNTIME_BAND_CLASS[view.band]}`} title={view.tooltip}>
      <div className={styles.opsRuntimeMain}>
        <span className={styles.opsRuntimeValue}>
          {queued ? `${view.primaryText} waiting` : view.primaryText}
        </span>
        {showTrack && view.fillPct !== null && view.p50Pct !== null && (
          <RuntimeTrack view={view} fillPct={view.fillPct} p50Pct={view.p50Pct} />
        )}
        {!queued && view.statusTag !== null && (
          <span className={styles.opsRuntimeTag}>{view.statusTag}</span>
        )}
      </div>
      <RuntimeMeta view={view} />
    </div>
  );
}
