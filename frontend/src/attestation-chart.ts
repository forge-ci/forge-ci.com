import {
  computeRowStages,
  isOverTypical,
  latency,
  type MergedCompletedRow,
  OUTCOME_KIND,
  ratioToBaseline,
} from "./attestation-model";
import { formatClockRange, formatShortClock } from "./time";
import {
  TOOLTIP,
  TOOLTIP_LABEL,
  TOOLTIP_SERIES,
  TOOLTIP_TIME,
  TOOLTIP_VALUE,
} from "./chart-tooltip";

const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Readonly<Record<string, string | number>>,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs !== undefined) {
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
  }
  return node;
}

function niceMaxMs(rawMax: number): number {
  if (rawMax <= 0) return 1000;
  // Every ceiling divides cleanly by 4 into crisp, unambiguous Y-axis ticks.
  const steps = [
    400, 800, 1000, 2000, 4000, 8000, 12_000, 16_000, 20_000, 24_000, 32_000, 40_000, 48_000,
    60_000, 80_000, 100_000, 120_000, 160_000, 200_000, 240_000, 360_000, 480_000, 600_000, 960_000,
    1_440_000,
  ];
  for (const step of steps) {
    if (rawMax <= step) return step;
  }
  const fourMin = 240_000;
  return Math.ceil(rawMax / fourMin) * fourMin;
}

export interface LatencyChartOptions {
  readonly rows: readonly MergedCompletedRow[];
  readonly baselineP50Ms: number | null;
  readonly resolveRowBaselineMs?: (row: MergedCompletedRow) => number | null;
  readonly p95Ms: number | null;
  readonly selectedKey: string | null;
  readonly onSelectRow: (key: string) => void;
}

export function renderLatencyChart(options: LatencyChartOptions): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "attest-chart-wrap";

  if (options.rows.length === 0) {
    const empty = document.createElement("div");
    empty.className = "attest-chart-empty";
    empty.textContent = "No 24h completions available yet to plot duration breakdown.";
    wrap.append(empty);
    return wrap;
  }

  // Plot chronologically oldest -> newest (left -> right)
  const ordered = [...options.rows].reverse();
  const stages = ordered.map((row) => computeRowStages(row));

  const maxRowMs = Math.max(...stages.map((s) => s.totalMs));
  const refHigh = Math.max(
    maxRowMs,
    options.baselineP50Ms !== null ? options.baselineP50Ms * 2 : 0,
    options.p95Ms ?? 0,
  );
  const yMax = niceMaxMs(refHigh * 1.12);

  const width = 540;
  const height = 228;
  const padLeft = 58;
  const padRight = 64;
  const padTop = 22;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const yOf = (ms: number): number => padTop + plotH - (Math.min(ms, yMax) / yMax) * plotH;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${String(width)} ${String(height)}`,
    class: "attest-latency-svg",
    role: "img",
    "aria-label": `24-hour attestation durations across ${String(ordered.length)} runs`,
  });

  // Horizontal gridlines & Y ticks (4 intervals)
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  for (const frac of ticks) {
    const val = yMax * frac;
    const y = yOf(val);
    svg.append(
      svgEl("line", {
        x1: padLeft,
        x2: width - padRight,
        y1: y.toFixed(1),
        y2: y.toFixed(1),
        class: frac === 0 ? "attest-axis-base" : "attest-grid-line",
      }),
    );
    const label = svgEl("text", {
      x: padLeft - 8,
      y: (y + 3.5).toFixed(1),
      "text-anchor": "end",
      class: "attest-axis-label",
    });
    label.textContent = val === 0 ? "0" : latency(val);
    svg.append(label);
  }

  // Reference lines: p50, 2× p50 (slow threshold), and p95 with collision-avoided labels
  const refLines: {
    readonly ms: number;
    readonly label: string;
    readonly cls: string;
    readonly lineY: number;
    labelY: number;
  }[] = [];
  if (options.baselineP50Ms !== null && options.baselineP50Ms > 0) {
    refLines.push({
      ms: options.baselineP50Ms,
      label: "p50",
      cls: "attest-ref-p50",
      lineY: yOf(options.baselineP50Ms),
      labelY: yOf(options.baselineP50Ms),
    });
    const twoX = options.baselineP50Ms * 2;
    if (twoX <= yMax) {
      refLines.push({
        ms: twoX,
        label: "2× p50",
        cls: "attest-ref-slow",
        lineY: yOf(twoX),
        labelY: yOf(twoX),
      });
    }
  }
  if (options.p95Ms !== null && options.p95Ms > 0 && options.p95Ms <= yMax) {
    const p95Y = yOf(options.p95Ms);
    if (options.baselineP50Ms === null || Math.abs(p95Y - yOf(options.baselineP50Ms)) >= 6) {
      refLines.push({
        ms: options.p95Ms,
        label: "p95",
        cls: "attest-ref-p95",
        lineY: p95Y,
        labelY: p95Y,
      });
    }
  }

  // Push colliding right-edge labels apart by at least 14px vertically
  refLines.sort((a, b) => a.lineY - b.lineY);
  const minLabelGap = 14;
  for (let i = 1; i < refLines.length; i += 1) {
    const prev = refLines[i - 1];
    const curr = refLines[i];
    if (prev !== undefined && curr !== undefined && curr.labelY - prev.labelY < minLabelGap) {
      curr.labelY = prev.labelY + minLabelGap;
    }
  }
  // Keep lowest label above X-axis
  const maxLabelY = padTop + plotH - 4;
  for (let i = refLines.length - 1; i >= 0; i -= 1) {
    const curr = refLines[i];
    if (curr === undefined) continue;
    if (curr.labelY > maxLabelY) curr.labelY = maxLabelY;
    const prev = refLines[i - 1];
    if (prev !== undefined && curr.labelY - prev.labelY < minLabelGap) {
      prev.labelY = Math.max(padTop - 2, curr.labelY - minLabelGap);
    }
  }

  for (const ref of refLines) {
    svg.append(
      svgEl("line", {
        x1: padLeft,
        x2: width - padRight,
        y1: ref.lineY.toFixed(1),
        y2: ref.lineY.toFixed(1),
        class: `attest-ref-line ${ref.cls}`,
      }),
    );
    const badge = svgEl("text", {
      x: width - padRight + 7,
      y: (ref.labelY + 3.5).toFixed(1),
      class: `attest-ref-label ${ref.cls}`,
    });
    badge.textContent = ref.label;
    svg.append(badge);
  }

  // Tooltip element (HTML overlay inside wrap)
  const tooltip = document.createElement("div");
  tooltip.className = `${TOOLTIP} attest-chart-tooltip`;
  tooltip.dataset["tooltip"] = "";
  tooltip.hidden = true;

  // Stacked bars
  const count = ordered.length;
  const slotW = plotW / count;
  const barW = Math.max(8, Math.min(24, slotW * 0.68));

  ordered.forEach((row, index) => {
    const seg = stages[index];
    if (seg === undefined) return;
    const x = padLeft + index * slotW + (slotW - barW) / 2;
    const isFailed = row.exitCode !== 0;
    const rowBaselineMs =
      options.resolveRowBaselineMs !== undefined
        ? options.resolveRowBaselineMs(row)
        : options.baselineP50Ms;
    const isSlow = isOverTypical(row.workerMs, rowBaselineMs);
    const isSelected = options.selectedKey === row.key;

    const group = svgEl("g", {
      class: `attest-bar-group${isSelected ? " is-selected" : ""}${isFailed ? " is-failed" : ""}`,
      tabindex: "0",
      role: "button",
      "aria-label": `${row.repo ?? row.action} on ${row.worker}, ${latency(row.workerMs)}, ${isFailed ? `exit ${String(row.exitCode)}` : "passed"}`,
    });

    // Invisible full-height hit target for effortless clicking & hovering
    group.append(
      svgEl("rect", {
        x: (padLeft + index * slotW).toFixed(1),
        y: padTop,
        width: slotW.toFixed(1),
        height: plotH,
        fill: "transparent",
      }),
    );

    const pieces: readonly (readonly [number, string])[] = [
      [seg.lockMs, "attest-seg-lock"],
      [seg.prepareMs, "attest-seg-prepare"],
      [seg.commandMs, "attest-seg-command"],
      [seg.postprocessMs, "attest-seg-post"],
      [seg.publishMs, "attest-seg-publish"],
    ];

    let cursorMs = 0;
    for (const [ms, cls] of pieces) {
      if (ms <= 0) continue;
      const yBottom = yOf(cursorMs);
      const yTop = yOf(cursorMs + ms);
      const h = Math.max(1.5, yBottom - yTop);
      group.append(
        svgEl("rect", {
          x: x.toFixed(1),
          y: (yBottom - h).toFixed(1),
          width: barW.toFixed(1),
          height: h.toFixed(1),
          rx: 1.5,
          class: `attest-bar-seg ${cls}`,
        }),
      );
      cursorMs += ms;
    }

    const topY = yOf(seg.totalMs);
    if (isSelected) {
      group.append(
        svgEl("rect", {
          x: (x - 2).toFixed(1),
          y: (topY - 2).toFixed(1),
          width: (barW + 4).toFixed(1),
          height: Math.max(4, yOf(0) - topY + 2).toFixed(1),
          rx: 3,
          class: "attest-bar-selection",
        }),
      );
    }

    if (isFailed) {
      group.append(
        svgEl("rect", {
          x: x.toFixed(1),
          y: topY.toFixed(1),
          width: barW.toFixed(1),
          height: Math.max(3, yOf(0) - topY).toFixed(1),
          rx: 1.5,
          class: "attest-bar-fail-outline",
        }),
      );
      group.append(
        svgEl("rect", {
          x: x.toFixed(1),
          y: Math.max(padTop, topY - 3).toFixed(1),
          width: barW.toFixed(1),
          height: 3.5,
          rx: 1,
          class: "attest-bar-fail-cap",
        }),
      );
      const mark = svgEl("text", {
        x: (x + barW / 2).toFixed(1),
        y: Math.max(padTop - 6, topY - 6).toFixed(1),
        "text-anchor": "middle",
        class: "attest-bar-fail-mark",
      });
      mark.textContent = "✕";
      group.append(mark);
    } else if (isSlow) {
      group.append(
        svgEl("rect", {
          x: x.toFixed(1),
          y: Math.max(padTop, topY - 4).toFixed(1),
          width: barW.toFixed(1),
          height: 2.5,
          rx: 1,
          class: "attest-bar-slow-cap",
        }),
      );
    }

    const showTip = (): void => {
      const ratio = ratioToBaseline(row.workerMs, rowBaselineMs);
      const header = document.createElement("div");
      header.className = TOOLTIP_TIME;
      header.textContent = `${formatClockRange(row.startedAtMs, row.finishedAtMs)} · ${row.worker}`;

      const title = document.createElement("div");
      title.className = TOOLTIP_SERIES;
      const strong = document.createElement("strong");
      strong.className = TOOLTIP_VALUE;
      strong.textContent = row.repo ?? row.crate ?? row.action;
      const actionSpan = document.createElement("span");
      actionSpan.className = TOOLTIP_LABEL;
      const failSuffix =
        row.outcomeKind === OUTCOME_KIND.WORKER_FAULT
          ? ` · worker fault (exit ${String(row.exitCode)})`
          : row.outcomeKind === OUTCOME_KIND.COMMAND_FAILED
            ? ` · command failed (exit ${String(row.exitCode)})`
            : isFailed
              ? ` · exit ${String(row.exitCode)}`
              : "";
      actionSpan.textContent = `${row.action}${failSuffix}`;
      title.append(strong, actionSpan);

      const total = document.createElement("div");
      total.className = TOOLTIP_SERIES;
      const durStrong = document.createElement("strong");
      durStrong.className = TOOLTIP_VALUE;
      durStrong.textContent = latency(row.workerMs);
      const ratioSpan = document.createElement("span");
      ratioSpan.className = TOOLTIP_LABEL;
      ratioSpan.textContent = ratio !== null ? `${ratio.toFixed(1)}× p50` : "click bar to inspect";
      total.append(durStrong, ratioSpan);

      const split = document.createElement("div");
      split.className = "attest-tip-stages";
      split.textContent = `Lock ${latency(seg.lockMs)} · Prep ${latency(seg.prepareMs)} · Exec ${latency(seg.commandMs)} · Post ${latency(seg.postprocessMs)} · Pub ${latency(seg.publishMs)}`;

      tooltip.replaceChildren(header, title, total, split);
      tooltip.hidden = false;
      const pctX = ((x + barW / 2) / width) * 100;
      tooltip.style.left = pctX > 62 ? "auto" : `${String(Math.max(4, pctX))}%`;
      tooltip.style.right = pctX > 62 ? `${String(Math.max(4, 100 - pctX))}%` : "auto";
    };

    group.addEventListener("mouseenter", showTip);
    group.addEventListener("focus", showTip);
    group.addEventListener("mouseleave", () => {
      tooltip.hidden = true;
    });
    group.addEventListener("blur", () => {
      tooltip.hidden = true;
    });
    group.addEventListener("click", () => {
      options.onSelectRow(row.key);
    });
    group.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        options.onSelectRow(row.key);
      }
    });

    svg.append(group);
  });

  // Clean non-overlapping X-axis timestamps (up to 4 ticks)
  const xTickIndices =
    count <= 4
      ? ordered.map((_, idx) => idx)
      : [0, Math.floor((count - 1) / 3), Math.floor(((count - 1) * 2) / 3), count - 1];
  const used = new Set<number>();
  for (const idx of xTickIndices) {
    if (used.has(idx)) continue;
    used.add(idx);
    const row = ordered[idx];
    if (row === undefined) continue;
    const cx = padLeft + idx * slotW + slotW / 2;
    const anchor = idx === 0 ? "start" : idx === count - 1 ? "end" : "middle";
    const xPos = idx === 0 ? padLeft : idx === count - 1 ? width - padRight : cx;
    const tickLabel = svgEl("text", {
      x: xPos.toFixed(1),
      y: height - 8,
      "text-anchor": anchor,
      class: "attest-axis-label",
    });
    tickLabel.textContent = formatShortClock(row.startedAtMs);
    svg.append(tickLabel);
  }

  const plotWrap = document.createElement("div");
  plotWrap.className = "plot";
  plotWrap.append(svg, tooltip);

  const legend = document.createElement("ul");
  legend.className = "legend attest-stage-legend";
  const legendItems: readonly (readonly [string, string])[] = [
    ["Lock", "attest-seg-lock"],
    ["Prepare", "attest-seg-prepare"],
    ["Execute", "attest-seg-command"],
    ["Postprocess", "attest-seg-post"],
    ["Publish", "attest-seg-publish"],
  ];
  for (const [label, cls] of legendItems) {
    const li = document.createElement("li");
    const swatch = document.createElement("span");
    swatch.className = `attest-swatch ${cls}`;
    li.append(swatch, label);
    legend.append(li);
  }
  const failLi = document.createElement("li");
  const failMark = document.createElement("span");
  failMark.className = "attest-swatch-fail";
  failMark.textContent = "✕";
  failLi.append(failMark, "Failed");
  legend.append(failLi);

  wrap.append(plotWrap, legend);
  return wrap;
}
