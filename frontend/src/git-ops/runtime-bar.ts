import { node } from "../git-ops-dom";
import type { RuntimeBand, RuntimeMetricView } from "../git-ops-view";
import styles from "../git-ops.module.css";

const RUNTIME_BAND_CLASS: Readonly<Record<RuntimeBand, string>> = {
  normal: styles.opsRuntimeNormal,
  elevated: styles.opsRuntimeElevated,
  over_typical: styles.opsRuntimeOverTypical,
  over_p95: styles.opsRuntimeOverP95,
  no_baseline: styles.opsRuntimeNoBaseline,
};

export function renderRuntimeLegend(): HTMLElement {
  const legend = node("span");
  legend.className = styles.opsRuntimeLegend;
  legend.title =
    "Runtime bars plot elapsed time against each job's recent successful p50 (median) and p95 (95th percentile) durations.";
  const label = node("span", "Runtime markers:");
  const p50Item = node("span");
  p50Item.className = styles.opsLegendItem;
  const p50Swatch = node("span");
  p50Swatch.className = `${styles.opsLegendSwatch} ${styles.opsSwatchP50}`;
  p50Swatch.setAttribute("aria-hidden", "true");
  p50Item.append(p50Swatch, "p50");

  const p95Item = node("span");
  p95Item.className = styles.opsLegendItem;
  const p95Swatch = node("span");
  p95Swatch.className = `${styles.opsLegendSwatch} ${styles.opsSwatchP95}`;
  p95Swatch.setAttribute("aria-hidden", "true");
  p95Item.append(p95Swatch, "p95");

  legend.append(label, p50Item, p95Item);
  return legend;
}

function renderRuntimeTrack(view: RuntimeMetricView, fillPct: number, p50Pct: number): HTMLElement {
  const track = node("span");
  track.className = styles.opsRuntimeTrack;
  track.setAttribute("role", "img");
  track.setAttribute("aria-label", view.ariaLabel);
  track.style.setProperty("--fill-pct", `${String(fillPct)}%`);
  track.style.setProperty("--p50-pct", `${String(p50Pct)}%`);

  if (view.p95Pct !== null) {
    track.style.setProperty("--p95-pct", `${String(view.p95Pct)}%`);
    track.style.setProperty("--p95-width", `${String(Math.max(0, view.p95Pct - p50Pct))}%`);
    const p95Band = node("span");
    p95Band.className = styles.opsRuntimeP95Band;
    track.append(p95Band);
  }

  const fill = node("span");
  fill.className = styles.opsRuntimeFill;
  track.append(fill);

  const p50Marker = node("span");
  p50Marker.className = `${styles.opsRuntimeMarker} ${styles.opsMarkerP50} ops-baseline`;
  track.append(p50Marker);

  if (view.p95Pct !== null) {
    const p95Marker = node("span");
    p95Marker.className = `${styles.opsRuntimeMarker} ${styles.opsMarkerP95}`;
    track.append(p95Marker);
  }

  return track;
}

export function renderRuntimeMetricCell(view: RuntimeMetricView, isQueued: boolean): HTMLElement {
  const container = node("div");
  container.className = `${styles.opsRuntime} ${RUNTIME_BAND_CLASS[view.band]}`;
  container.title = view.tooltip;

  const mainRow = node("div");
  mainRow.className = styles.opsRuntimeMain;
  const elapsed = node("span", isQueued ? `${view.primaryText} waiting` : view.primaryText);
  elapsed.className = styles.opsRuntimeValue;
  mainRow.append(elapsed);

  if (!isQueued && view.scaleMaxS !== null && view.fillPct !== null && view.p50Pct !== null) {
    mainRow.append(renderRuntimeTrack(view, view.fillPct, view.p50Pct));
  }

  if (!isQueued && view.statusTag !== null) {
    const tag = node("span", view.statusTag);
    tag.className = styles.opsRuntimeTag;
    mainRow.append(tag);
  }

  container.append(mainRow);

  if (view.baselineText !== null || view.eta !== null) {
    const meta = node("span");
    meta.className = styles.opsRuntimeMeta;
    if (view.baselineText !== null) {
      meta.append(view.baselineText);
    }
    if (view.eta !== null) {
      if (view.baselineText !== null) meta.append(" · ");
      const etaEl = node("span", view.eta.text);
      etaEl.className =
        view.eta.tone === "overdue"
          ? `${styles.opsRuntimeEta} ${styles.opsEtaOverdue}`
          : styles.opsRuntimeEta;
      etaEl.title = view.eta.tooltip;
      meta.append(etaEl);
    }
    container.append(meta);
  }

  return container;
}
