import * as v from "valibot";

import type { AttestationOutputLine } from "./api";
import { readResponseJsonValidated } from "./api-validate";
import { fetchWithTimeout, SingleFlightTask } from "./async-runtime";
import { renderLatencyChart } from "./attestation-chart";
import { qs } from "./git-ops-dom";
import {
  type ActiveEntry,
  activeEntryKey,
  buildActiveEntries,
  type CompletedAttestation,
  computeRowStages,
  type Distribution,
  distPair,
  type EvaluatedHost,
  evaluateHost,
  evaluateSystemHealth,
  formatOffset,
  GATE_STAGES,
  type HostAttestationView,
  isOverTypical,
  latency,
  type LatencyBaselineIndex,
  latencyPrecise,
  type MergedCompletedRow,
  mergeRecentCompleted,
  OUTCOME_KIND,
  type OutcomeKind,
  PAIRED_STAGES,
  ratioToBaseline,
  resolveLatencyBaseline,
  shortSession,
  shortSha,
  stageDisplayLabel,
  stageTimingMs,
  type Stats,
  type SystemHealthVerdict,
} from "./attestation-model";
import { duration, pct } from "./format";
import {
  formatClock,
  formatDate,
  formatDateTimeTooltip,
  formatRelativeAge,
  formatTimeZoneLabel,
} from "./time";

export type { CompletedAttestation, Distribution, HostAttestationView, OutcomeKind, Stats };

export interface AttestationPanelHandle {
  updateLive(hosts: readonly HostAttestationView[], now: number): void;
  refreshStats(): Promise<void>;
  onHide(): void;
  dispose(): void;
}

const OUTBOX_FOLLOWUP_MS = 6000;
const SEARCH_DEBOUNCE_MS = 150;

type ViewFilter = "all" | "active" | "completed" | "failed" | "slow";

interface FilterState {
  view: ViewFilter;
  repo: string;
  worker: string;
  action: string;
  query: string;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function optionEl(value: string, label: string): HTMLOptionElement {
  const opt = document.createElement("option");
  opt.value = value;
  opt.textContent = label;
  return opt;
}

function updateSelectOptions(
  select: HTMLSelectElement,
  values: readonly (readonly [string, string])[],
  selected: string,
): void {
  const opts = [...values];
  if (!values.some(([v]) => v === selected)) opts.push([selected, selected]);
  if (
    opts.length !== select.options.length ||
    opts.some(([value, label], index) => {
      const existing = select.options.item(index);
      return existing?.value !== value || existing.textContent !== label;
    })
  ) {
    select.replaceChildren(...opts.map(([v, l]) => optionEl(v, l)));
  }
  select.value = selected;
}

function durationBar(durationMs: number, baselineMs: number | null): HTMLElement {
  const wrap = el("span", "ops-timing");
  const over = isOverTypical(durationMs, baselineMs);
  const ratio = ratioToBaseline(durationMs, baselineMs);

  if (baselineMs !== null && baselineMs > 0) {
    const barWrap = el("span", `ops-bar ops-baseline${over ? " ops-warning" : ""}`);
    const progress = document.createElement("progress");
    const max = Math.max(baselineMs * 2.5, 1);
    progress.max = max;
    progress.value = Math.min(durationMs, max);
    const label = `Duration ${latency(durationMs)}, 24h p50 ${latency(baselineMs)}`;
    progress.setAttribute("aria-label", label);
    wrap.title = label;
    barWrap.append(progress);
    wrap.append(barWrap);
  }

  wrap.append(el("span", "attest-dur-value", latency(durationMs)));
  if (ratio !== null && ratio >= 1.5) {
    wrap.append(
      el("span", `attest-ratio-pill${over ? " attest-ratio-warn" : ""}`, `${ratio.toFixed(1)}×`),
    );
  }
  return wrap;
}

function renderStageMicroBar(row: MergedCompletedRow): HTMLElement {
  const seg = computeRowStages(row);
  const wrap = el("div", "attest-stage-split");
  const track = el("div", "attest-micro-track");
  track.title = `Lock ${latency(seg.lockMs)} · Prep ${latency(seg.prepareMs)} · Exec ${latency(seg.commandMs)} · Post ${latency(seg.postprocessMs)} · Pub ${latency(seg.publishMs)}`;

  const parts: readonly (readonly [number, string, string])[] = [
    [seg.lockMs, "attest-seg-lock", "Lock"],
    [seg.prepareMs, "attest-seg-prepare", "Prep"],
    [seg.commandMs, "attest-seg-command", "Exec"],
    [seg.postprocessMs, "attest-seg-post", "Post"],
    [seg.publishMs, "attest-seg-publish", "Pub"],
  ];

  let dominantLabel = "Exec";
  let dominantMs = -1;
  for (const [ms, cls, label] of parts) {
    if (ms > dominantMs) {
      dominantMs = ms;
      dominantLabel = label;
    }
    if (ms <= 0) continue;
    const widthPct = Math.max(2, (ms / seg.totalMs) * 100);
    const slice = el("span", `attest-micro-seg ${cls}`);
    slice.style.width = `${widthPct.toFixed(1)}%`;
    track.append(slice);
  }

  const domPct = seg.totalMs > 0 ? Math.round((Math.max(0, dominantMs) / seg.totalMs) * 100) : 0;
  const caption = el(
    "span",
    "attest-micro-caption",
    seg.lockMs >= 2000 ? `Lock ${latency(seg.lockMs)}` : `${dominantLabel} ${String(domPct)}%`,
  );
  if (seg.lockMs >= 2000) caption.classList.add("attest-text-warn");
  wrap.append(track, caption);
  return wrap;
}

function renderRepoCell(
  repo: string | null | undefined,
  crate: string | null | undefined,
  target: string | null | undefined,
  fallback: string,
): HTMLElement {
  const cell = el("div", "attest-cell-stack");
  const primary = repo ?? crate ?? fallback;
  cell.append(el("strong", "attest-repo-name", primary));
  const subParts: string[] = [];
  if (repo !== null && repo !== undefined && crate !== null && crate !== undefined) {
    subParts.push(crate);
  }
  if (target !== null && target !== undefined) {
    subParts.push(target);
  }
  if (subParts.length > 0) {
    cell.append(el("span", "attest-cell-sub", subParts.join(" · ")));
  }
  return cell;
}

function renderRefCell(
  branch: string | null | undefined,
  commit: string | null | undefined,
  kind?: "paired" | "gate",
): HTMLElement {
  const cell = el("div", "attest-cell-stack");
  const top = el("div", "attest-ref-line");
  top.append(el("span", "attest-branch", branch ?? "—"));
  if (commit !== null && commit !== undefined) {
    const sha = el("code", "attest-sha", shortSha(commit));
    sha.title = commit;
    top.append(sha);
  }
  cell.append(top);
  if (kind !== undefined) {
    cell.append(
      el(
        "span",
        `attest-kind-tag attest-kind-${kind}`,
        kind === "gate" ? "Remote gate" : "Paired worker",
      ),
    );
  }
  return cell;
}

function renderTimeCell(unixMs: number): HTMLElement {
  const span = el("span", "attest-time-cell", formatClock(unixMs));
  span.title = formatDateTimeTooltip(unixMs);
  return span;
}

function renderOutputViewer(
  key: string,
  lines: readonly AttestationOutputLine[],
  totalLines: number | undefined,
  truncated: boolean | undefined,
  stderrOnlySet: Set<string>,
  rerender: () => void,
  emptyReason: string,
): HTMLElement {
  const panel = el("div", "attest-output-panel");
  const header = el("div", "attest-output-header");

  const stderrCount = lines.filter((line) => line.stream === "stderr").length;
  const stderrOnly = stderrOnlySet.has(key);
  const shown = stderrOnly ? lines.filter((line) => line.stream === "stderr") : lines;

  const summaryText =
    lines.length === 0
      ? emptyReason
      : truncated === true && totalLines !== undefined && totalLines > lines.length
        ? `Showing latest ${String(lines.length)} of ${String(totalLines)} lines (scrubbed)`
        : `${String(lines.length)} lines captured · ${String(stderrCount)} stderr (scrubbed)`;

  header.append(el("span", "attest-output-meta", summaryText));

  const actions = el("div", "attest-output-actions");
  if (lines.length > 0) {
    const allBtn = el("button", "attest-mini-btn", `All (${String(lines.length)})`);
    allBtn.type = "button";
    allBtn.setAttribute("aria-pressed", String(!stderrOnly));
    allBtn.addEventListener("click", () => {
      stderrOnlySet.delete(key);
      rerender();
    });

    const errBtn = el("button", "attest-mini-btn", `stderr (${String(stderrCount)})`);
    errBtn.type = "button";
    errBtn.setAttribute("aria-pressed", String(stderrOnly));
    errBtn.disabled = stderrCount === 0;
    errBtn.addEventListener("click", () => {
      stderrOnlySet.add(key);
      rerender();
    });

    const copy = el("button", "attest-mini-btn", "Copy");
    copy.type = "button";
    copy.addEventListener("click", () => {
      const payload = shown.map((line) => `[${line.stream}] ${line.text}`).join("\n");
      if ("clipboard" in navigator) {
        void navigator.clipboard.writeText(payload).then(
          () => {
            copy.textContent = "Copied";
          },
          () => {
            copy.textContent = "Copy failed";
          },
        );
      }
    });
    actions.append(allBtn, errBtn, copy);
  }
  header.append(actions);
  panel.append(header);

  if (shown.length === 0) {
    panel.append(el("p", "attest-output-empty", emptyReason));
    return panel;
  }

  const log = el("div", "attest-output-lines");
  log.setAttribute("role", "log");
  for (const line of shown) {
    const row = el("div", `attest-output-line attest-stream-${line.stream}`);
    row.append(
      el(
        "span",
        `attest-stream-tag attest-stream-tag-${line.stream}`,
        line.stream === "stderr" ? "stderr" : "stdout",
      ),
      el("span", "attest-line-time", formatOffset(line.tMs)),
      el("span", "attest-line-text", line.text),
    );
    log.append(row);
  }
  panel.append(log);
  return panel;
}

function addAttrItem(
  grid: HTMLElement,
  label: string,
  value: string | HTMLElement,
  opts?: { readonly mono?: boolean; readonly title?: string; readonly extraClass?: string },
): void {
  const item = el(
    "div",
    opts?.extraClass !== undefined ? `attest-attr-item ${opts.extraClass}` : "attest-attr-item",
  );
  item.append(el("dt", undefined, label));
  const dd = el("dd", opts?.mono === true ? "attest-mono" : undefined);
  if (typeof value === "string") dd.textContent = value;
  else dd.append(value);
  if (opts?.title !== undefined) dd.title = opts.title;
  item.append(dd);
  grid.append(item);
}

function formatTimestampStack(unixMs: number): HTMLElement {
  const stack = el("div", "attest-ts-stack");
  stack.title = formatDateTimeTooltip(unixMs);
  stack.append(
    el("span", "attest-ts-local", formatClock(unixMs)),
    el("span", "attest-ts-date attest-mono", formatDate(unixMs)),
  );
  return stack;
}

function renderActiveInspector(
  entry: ActiveEntry,
  baselineMs: number | null,
  stderrOnlySet: Set<string>,
  rerender: () => void,
): HTMLElement {
  const req = entry.request;
  const drawer = el("div", "attest-inspector");

  const attrs = el("dl", "attest-attr-grid");
  addAttrItem(attrs, "Repository", req.repo ?? "—");
  addAttrItem(attrs, "Branch", req.branch ?? "—");
  addAttrItem(attrs, "Commit", req.commit !== undefined ? shortSha(req.commit) : "—", {
    mono: true,
    ...(req.commit === undefined ? {} : { title: req.commit }),
  });
  addAttrItem(attrs, "Crate", req.crate ?? "—", { mono: true });
  addAttrItem(attrs, "Action", req.action ?? "attestation", { mono: true });
  addAttrItem(attrs, "Target", req.target ?? "—", { mono: true });
  addAttrItem(
    attrs,
    "Worker / Slot",
    req.slot !== undefined ? `${entry.hostLabel} · slot ${String(req.slot)}` : entry.hostLabel,
  );
  addAttrItem(attrs, "CPU", pct(req.cpuPct));
  addAttrItem(attrs, "Started", formatTimestampStack(entry.startedAtMs));
  const ratio = ratioToBaseline(entry.elapsedMs, baselineMs);
  addAttrItem(
    attrs,
    "Elapsed",
    ratio !== null
      ? `${latency(entry.elapsedMs)} (${ratio.toFixed(1)}× p50)`
      : latency(entry.elapsedMs),
  );
  addAttrItem(attrs, "Session", req.session ?? "—", {
    mono: true,
    extraClass: "attest-attr-span2",
    ...(req.session === undefined ? {} : { title: req.session }),
  });
  addAttrItem(attrs, "Command", el("code", "attest-cmd-bar", req.command), {
    extraClass: "attest-attr-full",
  });
  drawer.append(attrs);

  // Stage stepper
  const stages = req.kind === "gate" ? GATE_STAGES : PAIRED_STAGES;
  const activeIdx =
    req.stage === undefined
      ? -1
      : stages.findIndex((spec) => spec.matchStages.includes(req.stage ?? ""));
  const stepper = el("ol", "attest-stepper");
  stepper.setAttribute("aria-label", "Active pipeline stages");
  stages.forEach((spec, idx) => {
    const state =
      activeIdx < 0
        ? "unknown"
        : idx < activeIdx
          ? "done"
          : idx === activeIdx
            ? "active"
            : "pending";
    const item = el("li", `attest-step attest-step-${state}`);
    item.append(el("span", "attest-step-name", spec.label));
    const doneMs = stageTimingMs(req.timings, spec.id);
    if (state === "done" && doneMs !== undefined) {
      item.append(el("span", "attest-step-time", latency(doneMs)));
    } else if (state === "active" && req.stageElapsedS !== undefined) {
      item.append(el("span", "attest-step-time", duration(req.stageElapsedS)));
    }
    stepper.append(item);
  });
  drawer.append(stepper);

  drawer.append(
    renderOutputViewer(
      `active:${entry.key}`,
      req.outputTail ?? [],
      req.outputLinesTotal,
      req.outputTruncated,
      stderrOnlySet,
      rerender,
      "Live stdout/stderr snapshot not yet available for this process.",
    ),
  );
  return drawer;
}

function outcomeInspectorLabel(row: MergedCompletedRow): string {
  if (row.outcomeKind === OUTCOME_KIND.WORKER_FAULT) {
    return `Worker fault (exit ${String(row.exitCode)})`;
  }
  if (row.outcomeKind === OUTCOME_KIND.COMMAND_FAILED) {
    return `Command failed (exit ${String(row.exitCode)})`;
  }
  if (row.outcomeKind === OUTCOME_KIND.OK || row.exitCode === 0) {
    return "Passed (exit 0)";
  }
  return `Failed (exit ${String(row.exitCode)})`;
}

function outcomeBadgeSpec(row: MergedCompletedRow): {
  readonly className: string;
  readonly label: string;
  readonly title?: string;
} {
  if (row.outcomeKind === OUTCOME_KIND.WORKER_FAULT) {
    return {
      className: "attest-badge attest-badge-fail",
      label: `✕ Worker fault (${String(row.exitCode)})`,
      title: `Worker infrastructure fault (exit ${String(row.exitCode)})`,
    };
  }
  if (row.outcomeKind === OUTCOME_KIND.COMMAND_FAILED) {
    return {
      className: "attest-badge attest-badge-warn",
      label: `▲ Exit ${String(row.exitCode)}`,
      title: `Command failed (exit ${String(row.exitCode)}) — user lint/check exit`,
    };
  }
  if (row.outcomeKind === OUTCOME_KIND.OK || row.exitCode === 0) {
    return {
      className: "attest-badge attest-badge-pass",
      label: "● Passed",
    };
  }
  return {
    className: "attest-badge attest-badge-fail",
    label: `✕ Exit ${String(row.exitCode)}`,
  };
}

function renderCompletedInspector(
  row: MergedCompletedRow,
  baselineMs: number | null,
  stderrOnlySet: Set<string>,
  rerender: () => void,
): HTMLElement {
  const drawer = el("div", "attest-inspector");
  const seg = computeRowStages(row);

  const attrs = el("dl", "attest-attr-grid");
  addAttrItem(attrs, "Repository", row.repo ?? "—");
  addAttrItem(attrs, "Branch", row.branch ?? "—");
  addAttrItem(attrs, "Commit", row.commit !== null ? shortSha(row.commit) : "—", {
    mono: true,
    ...(row.commit === null ? {} : { title: row.commit }),
  });
  addAttrItem(attrs, "Crate", row.crate ?? "—", { mono: true });
  addAttrItem(attrs, "Action", row.action, { mono: true });
  addAttrItem(attrs, "Target", row.target ?? "—", { mono: true });
  addAttrItem(
    attrs,
    "Worker / Slot",
    row.slot !== null ? `${row.worker} · slot ${String(row.slot)}` : row.worker,
  );
  addAttrItem(attrs, "Outcome", outcomeInspectorLabel(row));
  addAttrItem(attrs, "Started", formatTimestampStack(row.startedAtMs));
  addAttrItem(attrs, "Ended", formatTimestampStack(row.finishedAtMs));
  const ratio = ratioToBaseline(row.workerMs, baselineMs);
  addAttrItem(
    attrs,
    "Duration",
    ratio !== null ? `${latency(row.workerMs)} (${ratio.toFixed(1)}× p50)` : latency(row.workerMs),
  );
  addAttrItem(attrs, "Session", row.session, {
    mono: true,
    extraClass: "attest-attr-span2",
    title: row.session,
  });
  drawer.append(attrs);

  const stepper = el("ol", "attest-stepper");
  stepper.setAttribute("aria-label", "Completed pipeline stage breakdown");
  const stepEntries: readonly (readonly [string, number | undefined, string])[] = [
    ["Lock", row.lockMs, "attest-seg-lock"],
    ["Prepare", row.preparationMs, "attest-seg-prepare"],
    ["Execute", row.commandMs, "attest-seg-command"],
    ["Postprocess", row.postprocessingMs, "attest-seg-post"],
    ["Publish", row.publicationMs, "attest-seg-publish"],
  ];
  for (const [label, ms, segCls] of stepEntries) {
    const item = el(
      "li",
      `attest-step ${ms !== undefined ? "attest-step-done" : "attest-step-pending"}`,
    );
    const dot = el("span", `attest-swatch ${segCls}`);
    const sharePct =
      ms !== undefined && seg.totalMs > 0 ? Math.round((ms / seg.totalMs) * 100) : null;
    item.append(
      dot,
      el("span", "attest-step-name", label),
      el(
        "span",
        "attest-step-time",
        ms === undefined ? "—" : `${latency(ms)} (${String(sharePct ?? 0)}%)`,
      ),
    );
    stepper.append(item);
  }
  drawer.append(stepper);

  drawer.append(
    renderOutputViewer(
      `recent:${row.key}`,
      row.outputTail,
      row.outputLinesTotal,
      row.outputTruncated,
      stderrOnlySet,
      rerender,
      "No stdout/stderr ring-buffer snapshot retained for this historical Signal row (worker retains the latest completed tails in memory).",
    ),
  );
  return drawer;
}

export function mountAttestationStats(panel: HTMLElement): AttestationPanelHandle {
  const section = el("section", "attest-root");
  const headerBar = el("div", "attest-header");
  const verdictBox = el("div");
  const cardsBox = el("div", "ops-cards attest-cards");
  const diagGrid = el("div", "attest-diag-grid");
  const chartCard = el("section", "chart-card attest-panel");
  const pipelineCard = el("section", "chart-card attest-panel");
  diagGrid.append(chartCard, pipelineCard);

  const controls = el("div", "ops-filters attest-filters");
  const viewSelect = document.createElement("select");
  const repoSelect = document.createElement("select");
  const workerSelect = document.createElement("select");
  const actionSelect = document.createElement("select");
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.placeholder = "Search repo, branch, commit, crate, action, worker…";
  searchInput.setAttribute("aria-label", "Search attestations");
  searchInput.maxLength = 200;
  const clearBtn = el("button", undefined, "Clear filters");
  clearBtn.type = "button";

  const addFilterChip = (labelText: string, select: HTMLSelectElement): void => {
    const label = el("label", undefined, labelText);
    label.append(select);
    controls.append(label);
  };
  addFilterChip("View", viewSelect);
  addFilterChip("Repo", repoSelect);
  addFilterChip("Worker", workerSelect);
  addFilterChip("Action", actionSelect);
  controls.append(searchInput, clearBtn);

  const tablesWrap = el("div", "attest-tables");
  const activeSection = el("section", "chart-card attest-panel");
  const completedSection = el("section", "chart-card attest-panel");
  tablesWrap.append(activeSection, completedSection);

  section.append(headerBar, verdictBox, cardsBox, diagGrid, controls, tablesWrap);
  panel.replaceChildren(section);

  let latestHosts: readonly HostAttestationView[] = [];
  let latestNow = Date.now() / 1000;
  let statsState:
    | { readonly kind: "loading" }
    | { readonly kind: "ok"; readonly stats: Stats }
    | { readonly kind: "error" } = { kind: "loading" };
  let previousActiveKeys = new Set<string>();
  let followupTimer: number | undefined;
  let searchDebounceTimer: number | undefined;
  let wasConnected = panel.isConnected;
  let disposed = false;
  const statsTask = new SingleFlightTask();
  const expandedRows = new Set<string>();
  const stderrOnlySet = new Set<string>();
  let selectedChartKey: string | null = null;

  function clearFollowupTimer(): void {
    if (followupTimer !== undefined) {
      window.clearTimeout(followupTimer);
      followupTimer = undefined;
    }
  }

  function clearSearchDebounce(): void {
    if (searchDebounceTimer !== undefined) {
      window.clearTimeout(searchDebounceTimer);
      searchDebounceTimer = undefined;
    }
  }

  const onVisibilityChange = (): void => {
    if (document.hidden) clearFollowupTimer();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  const hiddenObserver = new MutationObserver(() => {
    if (panel.hidden !== false) clearFollowupTimer();
  });
  hiddenObserver.observe(panel, { attributes: true, attributeFilter: ["hidden"] });

  const filter: FilterState = {
    view: "all",
    repo: "",
    worker: "",
    action: "",
    query: "",
  };

  viewSelect.addEventListener("change", () => {
    const val = viewSelect.value;
    if (
      val === "all" ||
      val === "active" ||
      val === "completed" ||
      val === "failed" ||
      val === "slow"
    ) {
      filter.view = val;
      renderAll();
    }
  });
  repoSelect.addEventListener("change", () => {
    filter.repo = repoSelect.value;
    renderAll();
  });
  workerSelect.addEventListener("change", () => {
    filter.worker = workerSelect.value;
    renderAll();
  });
  actionSelect.addEventListener("change", () => {
    filter.action = actionSelect.value;
    renderAll();
  });
  searchInput.addEventListener("input", () => {
    clearSearchDebounce();
    const nextQuery = searchInput.value.trim().toLowerCase();
    searchDebounceTimer = window.setTimeout(() => {
      searchDebounceTimer = undefined;
      if (disposed) return;
      if (filter.query !== nextQuery) {
        filter.query = nextQuery;
        renderAll();
      }
    }, SEARCH_DEBOUNCE_MS);
  });
  clearBtn.addEventListener("click", () => {
    clearSearchDebounce();
    filter.view = "all";
    filter.repo = "";
    filter.worker = "";
    filter.action = "";
    filter.query = "";
    searchInput.value = "";
    renderAll();
  });

  function renderHeader(evaluated: readonly EvaluatedHost[], verdict: SystemHealthVerdict): void {
    const left = el("div");
    const h2 = el("h2", "attest-title", "Attestations");
    const sub = el(
      "p",
      "attest-subtitle",
      evaluated.length > 0
        ? `Live paired-worker & remote-gate telemetry (${String(verdict.reportingWorkers)}/${String(evaluated.length)} reporting) paired with authoritative 24h Signal statistics.`
        : "Paired-worker & remote-gate pipeline diagnostics paired with 24h Signal statistics.",
    );
    left.append(h2, sub);

    const right = el("div", "attest-header-actions");
    const refresh = el("button", "admin-details-button", "Refresh 24h stats");
    refresh.type = "button";
    refresh.disabled = statsState.kind === "loading";
    refresh.addEventListener("click", () => void refreshStats());
    right.append(refresh);

    headerBar.replaceChildren(left, right);
  }

  function renderVerdict(verdict: SystemHealthVerdict): void {
    const banner = el("div", `attest-verdict attest-verdict-${verdict.level}`);
    banner.setAttribute("role", "status");
    const iconText = verdict.level === "nominal" ? "●" : verdict.level === "warn" ? "▲" : "✕";
    const head = el("div", "attest-verdict-head");
    const copy = el("div", "attest-verdict-copy");
    copy.append(
      el("strong", "attest-verdict-title", verdict.title),
      el("span", "attest-verdict-summary", verdict.summary),
    );
    head.append(el("span", "attest-verdict-icon", iconText), copy);
    banner.append(head);

    if (verdict.findings.length > 0) {
      const list = el("ul", "attest-verdict-findings");
      for (const finding of verdict.findings) {
        const li = el("li", `attest-finding attest-finding-${finding.severity}`, finding.text);
        list.append(li);
      }
      banner.append(list);
    }
    verdictBox.replaceChildren(banner);
  }

  function renderKpiCards(
    stats: Stats | null,
    evaluated: readonly EvaluatedHost[],
    active: readonly ActiveEntry[],
    verdict: SystemHealthVerdict,
  ): void {
    const totalCpu = evaluated.reduce((sum, h) => sum + (h.freshAttestation?.cpuPct ?? 0), 0);
    const outboxValue =
      verdict.deliveryErrors > 0
        ? `Fault (${String(verdict.outboxPending)})`
        : evaluated.every((h) => h.freshAttestation?.pipeline === undefined)
          ? "—"
          : `${String(verdict.outboxPending)} queued`;
    const outboxTone =
      verdict.deliveryErrors > 0 ? "danger" : verdict.outboxPending > 0 ? "warn" : "ok";

    const specs: readonly {
      readonly label: string;
      readonly value: string;
      readonly caption: string;
      readonly filterView?: ViewFilter;
      readonly tone?: "ok" | "warn" | "danger";
    }[] = [
      {
        label: "Active now",
        value: String(active.length),
        caption: `${String(verdict.reportingWorkers)}/${String(evaluated.length)} workers · CPU ${pct(totalCpu)}`,
        filterView: "active",
      },
      {
        label: "Completed · 24h",
        value: stats !== null ? String(stats.completed) : statsState.kind === "loading" ? "…" : "—",
        caption:
          verdict.passRatePct !== null
            ? `${String(verdict.passRatePct)}% pass · ${String(stats?.succeeded ?? 0)} ok`
            : statsState.kind === "error"
              ? "Signal unavailable"
              : "24h rolling window",
        filterView: "completed",
      },
      {
        label: verdict.outcomes.hasClassifiedOutcomes ? "Worker faults · 24h" : "Failed · 24h",
        value:
          stats !== null
            ? String(
                verdict.outcomes.hasClassifiedOutcomes
                  ? verdict.outcomes.workerFaults
                  : stats.failed,
              )
            : "—",
        caption:
          stats === null
            ? "Signal stats pending"
            : verdict.outcomes.hasClassifiedOutcomes
              ? `${String(verdict.outcomes.commandFailures)} command failed · of ${String(stats.completed)}`
              : `Of ${String(stats.completed)} completions`,
        filterView: "failed",
        tone:
          stats === null
            ? "ok"
            : verdict.outcomes.hasClassifiedOutcomes
              ? verdict.outcomes.workerFaults > 0
                ? "danger"
                : verdict.outcomes.commandFailures > 0
                  ? "warn"
                  : "ok"
              : stats.failed > 0
                ? "warn"
                : "ok",
      },
      {
        label: "Over 2× p50",
        value: String(verdict.slowCount),
        caption:
          verdict.slowActive > 0
            ? `${String(verdict.slowCompleted)} completed · ${String(verdict.slowActive)} active`
            : verdict.baselines.isHomogeneous
              ? "Duration >2× p50"
              : "Duration >2× class p50",
        filterView: "slow",
        tone: verdict.slowCount > 0 ? "warn" : "ok",
      },
      {
        label: "Duration p50 / p95",
        value: distPair(stats?.worker_ms),
        caption:
          verdict.tailRatio !== null
            ? `Tail ${verdict.tailRatio.toFixed(1)}× · Lock p95 ${latency(stats?.lock_ms?.p95)}`
            : `Command ${distPair(stats?.command_ms)}`,
        tone: verdict.tailRatio !== null && verdict.tailRatio >= 3 ? "warn" : "ok",
      },
      {
        label: "Outbox & Signal",
        value: outboxValue,
        caption:
          statsState.kind === "error"
            ? "Signal stats unreachable"
            : verdict.deliveryErrors > 0
              ? `${String(verdict.deliveryErrors)} worker delivery fault`
              : "Worker → Signal POST",
        tone: statsState.kind === "error" ? "danger" : outboxTone,
      },
    ];

    cardsBox.replaceChildren(
      ...specs.map((spec) => {
        const card =
          spec.filterView !== undefined
            ? el("button", "host-card ops-stat")
            : el("div", "host-card ops-stat");
        if (spec.tone === "danger") card.classList.add("attest-stat-danger");
        else if (spec.tone === "warn") card.classList.add("attest-stat-warn");
        if (card instanceof HTMLButtonElement && spec.filterView !== undefined) {
          const targetView = spec.filterView;
          card.type = "button";
          card.setAttribute("aria-pressed", String(filter.view === targetView));
          card.addEventListener("click", () => {
            filter.view = filter.view === targetView ? "all" : targetView;
            renderAll();
          });
        }
        card.append(
          el("span", "attest-stat-label", spec.label),
          el("strong", "attest-stat-value", spec.value),
          el("small", "attest-stat-caption", spec.caption),
        );
        return card;
      }),
    );
  }

  function renderChartPanel(
    stats: Stats | null,
    completed: readonly MergedCompletedRow[],
    baselines: LatencyBaselineIndex,
  ): void {
    const head = el("div", "attest-panel-head");
    const left = el("div");
    left.append(
      el("h3", undefined, "24h Completion Duration & Stage Breakdown"),
      el(
        "p",
        "chart-desc",
        completed.length > 0
          ? `Latest ${String(completed.length)} completions (chronological left → right, local time ${formatTimeZoneLabel()}). Click any bar to inspect attributes & logs.`
          : "Chronological stacked stage latency against the 24h p50 and 2× p50 thresholds.",
      ),
    );
    head.append(left);
    const chartBaselineMs = baselines.isHomogeneous ? baselines.globalP50Ms : null;
    if (chartBaselineMs !== null) {
      head.append(
        el(
          "span",
          "pill attest-chart-pill",
          `p50 ${latencyPrecise(chartBaselineMs)} · 2× ${latencyPrecise(chartBaselineMs * 2)}`,
        ),
      );
    }

    const chart = renderLatencyChart({
      rows: completed,
      baselineP50Ms: chartBaselineMs,
      resolveRowBaselineMs: (row) =>
        resolveLatencyBaseline(baselines, { repo: row.repo, action: row.action })?.p50Ms ?? null,
      p95Ms: baselines.isHomogeneous ? (stats?.worker_ms.p95 ?? null) : null,
      selectedKey: selectedChartKey,
      onSelectRow: (key) => {
        selectedChartKey = key;
        expandedRows.add(`recent:${key}`);
        if (filter.view === "active") filter.view = "all";
        renderAll();
        const target = qs(
          completedSection,
          `[data-attest-row="recent:${CSS.escape(key)}"]`,
          HTMLElement,
        );
        target?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      },
    });
    chartCard.replaceChildren(head, chart);
  }

  function renderPipelinePanel(
    stats: Stats | null,
    evaluated: readonly EvaluatedHost[],
    active: readonly ActiveEntry[],
  ): void {
    const head = el("div", "attest-panel-head");
    const left = el("div");
    left.append(
      el("h3", undefined, "Attestation pipeline & worker fleet"),
      el(
        "p",
        "chart-desc",
        "Stage latencies (24h p50 / p95), live stage occupancy, and per-worker Signal outbox health.",
      ),
    );
    head.append(left);

    const totalP50 = Math.max(
      1,
      (stats?.lock_ms?.p50 ?? 0) +
        (stats?.preparation_ms?.p50 ?? 0) +
        (stats?.command_ms.p50 ?? 0) +
        (stats?.postprocessing_ms?.p50 ?? 0) +
        (stats?.publication_ms.p50 ?? 0),
    );

    const stageHead = el("div", "attest-stage-colhead");
    stageHead.append(
      el("span", undefined, "Stage"),
      el("span", undefined, "Latency share"),
      el("span", "attest-stage-dist", "24h p50 / p95"),
    );

    const stageList = el("ol", "attest-stage-flow");
    stageList.setAttribute("aria-label", "Attestation pipeline stages");
    const stageRows: readonly {
      readonly label: string;
      readonly segCls: string;
      readonly dist: Distribution | null | undefined;
      readonly activeCount: number;
      readonly warn: boolean;
    }[] = [
      {
        label: "Lock",
        segCls: "attest-seg-lock",
        dist: stats?.lock_ms,
        activeCount: active.filter((e) => e.request.stage === "lock" || e.request.stage === "setup")
          .length,
        warn: (stats?.lock_ms?.p95 ?? 0) >= 2000,
      },
      {
        label: "Prepare",
        segCls: "attest-seg-prepare",
        dist: stats?.preparation_ms,
        activeCount: active.filter((e) => e.request.stage === "prepare").length,
        warn: false,
      },
      {
        label: "Execute",
        segCls: "attest-seg-command",
        dist: stats?.command_ms,
        activeCount: active.filter(
          (e) =>
            e.request.stage === "command" ||
            e.request.stage === "dylint" ||
            e.request.stage === "gate" ||
            e.request.stage === undefined,
        ).length,
        warn: false,
      },
      {
        label: "Postprocess",
        segCls: "attest-seg-post",
        dist: stats?.postprocessing_ms,
        activeCount: active.filter(
          (e) => e.request.stage === "postprocess" || e.request.stage === "verify",
        ).length,
        warn: false,
      },
      {
        label: "Publish",
        segCls: "attest-seg-publish",
        dist: stats?.publication_ms,
        activeCount: active.filter(
          (e) => e.request.stage === "publish" || e.request.stage === "return",
        ).length,
        warn: (stats?.publication_ms.p95 ?? 0) >= 5000,
      },
    ];

    for (const st of stageRows) {
      const li = el(
        "li",
        `attest-stage-row${st.activeCount > 0 ? " is-active" : ""}${st.warn ? " is-warn" : ""}`,
      );
      const nameWrap = el("span", "attest-stage-name");
      nameWrap.append(el("span", `attest-swatch ${st.segCls}`), el("span", undefined, st.label));
      if (st.activeCount > 0) {
        nameWrap.append(el("span", "attest-active-chip", `${String(st.activeCount)} live`));
      }
      const sharePct =
        st.dist?.p50 !== null && st.dist?.p50 !== undefined
          ? Math.min(100, Math.max(2, (st.dist.p50 / totalP50) * 100))
          : 0;
      const bar = el("span", "attest-stage-bar");
      const fill = el("span", `attest-stage-fill ${st.segCls}`);
      fill.style.width = `${sharePct.toFixed(1)}%`;
      bar.append(fill);
      const val = el("span", "attest-stage-dist", distPair(st.dist));
      li.append(nameWrap, bar, val);
      stageList.append(li);
    }

    // Worker fleet table
    const fleetWrap = el("div", "ops-scroll attest-fleet-scroll");
    const fleetTable = el("table", "attest-table attest-fleet-table");
    const thead = el("thead");
    const hrow = el("tr");
    for (const col of ["Worker", "Status", "Soldr", "Active", "CPU", "Outbox", "Delivery"]) {
      hrow.append(el("th", undefined, col));
    }
    thead.append(hrow);
    const tbody = el("tbody");
    if (evaluated.length === 0) {
      const tr = el("tr");
      const td = el("td", "attest-empty-cell", "Waiting for worker fleet telemetry…");
      td.colSpan = 7;
      tr.append(td);
      tbody.append(tr);
    } else {
      for (const host of evaluated) {
        const tr = el("tr");
        const att = host.freshAttestation;
        const pipe = att?.pipeline;
        const pillKind =
          host.state === "reporting"
            ? "live"
            : host.state === "stale" || host.state === "no-worker"
              ? "stale"
              : "none";
        const stateText =
          host.state === "reporting"
            ? "Reporting"
            : host.state === "stale"
              ? `Stale ${duration(host.staleAgeS ?? 0)}`
              : host.state === "no-worker"
                ? "No worker"
                : "Unreachable";
        const statusBadge = el("span", `status status-${pillKind}`);
        statusBadge.append(
          el("span", "status-icon", pillKind === "live" ? "●" : pillKind === "stale" ? "▲" : "○"),
          el("span", undefined, stateText),
        );

        const tdWorker = el("td", "attest-worker-col attest-wf-worker");
        tdWorker.dataset["label"] = "Worker";
        tdWorker.append(el("strong", undefined, host.view.label));
        const tdStatus = el("td", "attest-wf-status");
        tdStatus.dataset["label"] = "Status";
        tdStatus.append(statusBadge);
        const tdVer = el(
          "td",
          "attest-mono attest-num attest-wf-ver",
          pipe?.workerVersion !== undefined ? `v${pipe.workerVersion}` : "—",
        );
        tdVer.dataset["label"] = "Soldr";
        const tdActive = el(
          "td",
          "attest-num attest-wf-active",
          att !== undefined ? String(att.running) : "—",
        );
        tdActive.dataset["label"] = "Active";
        const tdCpu = el(
          "td",
          "attest-num attest-wf-cpu",
          att !== undefined ? pct(att.cpuPct) : "—",
        );
        tdCpu.dataset["label"] = "CPU";
        const tdOutbox = el(
          "td",
          "attest-num attest-wf-outbox",
          pipe?.outboxPending !== undefined ? `${String(pipe.outboxPending)} queued` : "—",
        );
        tdOutbox.dataset["label"] = "Outbox";
        if ((pipe?.outboxPending ?? 0) > 0) tdOutbox.classList.add("attest-text-warn");

        const tdDelivery = el("td", "attest-num attest-wf-delivery");
        tdDelivery.dataset["label"] = "Delivery";
        if (pipe?.lastDeliveryError !== undefined) {
          const httpMatch = /\bHTTP\s+(\d{3})\b/i.exec(pipe.lastDeliveryError);
          const shortErr = httpMatch?.[1] !== undefined ? `HTTP ${httpMatch[1]}` : "Fault";
          const errBadge = el("span", "attest-badge attest-badge-fail", `✕ ${shortErr}`);
          errBadge.title = pipe.lastDeliveryError;
          tdDelivery.append(errBadge);
        } else if (pipe?.statsConfigured === false) {
          tdDelivery.append(el("span", "attest-text-warn", "Unconfigured"));
        } else if (pipe?.lastDeliveryOkAt !== undefined) {
          const ageS = Math.max(0, latestNow - pipe.lastDeliveryOkAt);
          tdDelivery.textContent = `OK · ${formatRelativeAge(ageS)}`;
        } else if (pipe?.statsConfigured === true) {
          tdDelivery.textContent = "Configured";
        } else {
          tdDelivery.textContent = "—";
        }

        tr.append(tdWorker, tdStatus, tdVer, tdActive, tdCpu, tdOutbox, tdDelivery);
        tbody.append(tr);

        if (pipe?.lastDeliveryError !== undefined) {
          const faultTr = el("tr", "attest-fleet-fault-row");
          const faultTd = el("td");
          faultTd.colSpan = 7;
          faultTd.append(
            el("span", "attest-fleet-fault-label", `${host.view.label} delivery fault: `),
            el("code", "attest-fleet-fault-msg", pipe.lastDeliveryError),
          );
          faultTr.append(faultTd);
          tbody.append(faultTr);
        }
      }
    }
    fleetTable.append(thead, tbody);
    fleetWrap.append(fleetTable);

    pipelineCard.replaceChildren(head, stageHead, stageList, fleetWrap);
  }

  function updateFilterOptions(
    active: readonly ActiveEntry[],
    completed: readonly MergedCompletedRow[],
  ): void {
    const repos = new Set<string>();
    const workers = new Set<string>();
    const actions = new Set<string>();

    for (const entry of active) {
      if (entry.request.repo !== undefined) repos.add(entry.request.repo);
      workers.add(entry.hostLabel);
      if (entry.request.action !== undefined) actions.add(entry.request.action);
    }
    for (const row of completed) {
      if (row.repo !== null) repos.add(row.repo);
      workers.add(row.worker);
      actions.add(row.action);
    }

    const toOpts = (set: Set<string>): [string, string][] => [
      ["", "All"],
      ...[...set].sort((a, b) => a.localeCompare(b)).map((v): [string, string] => [v, v]),
    ];

    updateSelectOptions(
      viewSelect,
      [
        ["all", "All"],
        ["active", "Active"],
        ["completed", "Completed · 24h"],
        ["failed", "Failed"],
        ["slow", "Over typical (>2× p50)"],
      ],
      filter.view,
    );
    updateSelectOptions(repoSelect, toOpts(repos), filter.repo);
    updateSelectOptions(workerSelect, toOpts(workers), filter.worker);
    updateSelectOptions(actionSelect, toOpts(actions), filter.action);

    const hasActiveFilters =
      filter.view !== "all" ||
      filter.repo !== "" ||
      filter.worker !== "" ||
      filter.action !== "" ||
      filter.query !== "";
    clearBtn.disabled = !hasActiveFilters;
  }

  function matchesActive(entry: ActiveEntry, baselines: LatencyBaselineIndex): boolean {
    if (filter.view === "completed" || filter.view === "failed") return false;
    const rowBaselineMs =
      resolveLatencyBaseline(baselines, {
        repo: entry.request.repo ?? null,
        action: entry.request.action ?? null,
      })?.p50Ms ?? null;
    if (filter.view === "slow" && !isOverTypical(entry.elapsedMs, rowBaselineMs)) return false;
    if (filter.repo !== "" && entry.request.repo !== filter.repo) return false;
    if (
      filter.worker !== "" &&
      entry.hostLabel !== filter.worker &&
      entry.hostId !== filter.worker
    ) {
      return false;
    }
    if (filter.action !== "" && entry.request.action !== filter.action) return false;
    if (filter.query !== "") {
      const hay = [
        entry.hostLabel,
        entry.request.repo ?? "",
        entry.request.branch ?? "",
        entry.request.commit ?? "",
        entry.request.crate ?? "",
        entry.request.action ?? "",
        entry.request.target ?? "",
        entry.request.session ?? "",
        entry.request.command,
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(filter.query)) return false;
    }
    return true;
  }

  function matchesCompleted(row: MergedCompletedRow, baselines: LatencyBaselineIndex): boolean {
    if (filter.view === "active") return false;
    if (filter.view === "failed" && row.exitCode === 0) return false;
    const rowBaselineMs =
      resolveLatencyBaseline(baselines, { repo: row.repo, action: row.action })?.p50Ms ?? null;
    if (filter.view === "slow" && !isOverTypical(row.workerMs, rowBaselineMs)) return false;
    if (filter.repo !== "" && row.repo !== filter.repo) return false;
    if (filter.worker !== "" && row.worker !== filter.worker) return false;
    if (filter.action !== "" && row.action !== filter.action) return false;
    if (filter.query !== "") {
      const hay = [
        row.worker,
        row.repo ?? "",
        row.branch ?? "",
        row.commit ?? "",
        row.crate ?? "",
        row.action,
        row.target ?? "",
        row.session,
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(filter.query)) return false;
    }
    return true;
  }

  function renderActiveTable(
    evaluated: readonly EvaluatedHost[],
    allActive: readonly ActiveEntry[],
    filteredActive: readonly ActiveEntry[],
    baselines: LatencyBaselineIndex,
  ): void {
    const showSection = filter.view === "all" || filter.view === "active" || filter.view === "slow";
    activeSection.hidden = !showSection;
    if (!showSection) return;

    const reportingCount = evaluated.filter((h) => h.state === "reporting").length;
    const head = el("div", "attest-panel-head");
    const left = el("div");
    left.append(
      el("h3", undefined, `Active attestations (${String(filteredActive.length)})`),
      el(
        "p",
        "chart-desc",
        allActive.length === filteredActive.length
          ? `In-progress work across ${String(reportingCount)} of ${String(evaluated.length)} reporting workers.`
          : `Showing ${String(filteredActive.length)} of ${String(allActive.length)} active attestations (filtered).`,
      ),
    );
    head.append(left);

    const children: HTMLElement[] = [head];

    if (filteredActive.length === 0) {
      const msg =
        allActive.length > 0
          ? "No active attestations match the current filters."
          : evaluated.length === 0
            ? "Waiting for worker fleet status…"
            : reportingCount === 0
              ? "No attestation workers are currently reporting live telemetry."
              : "No attestations are currently running.";
      const empty = el("p", "empty", msg);
      empty.setAttribute("role", "status");
      children.push(empty);
      activeSection.replaceChildren(...children);
      return;
    }

    const scroll = el("div", "ops-scroll");
    const tbl = el("table", "attest-table");
    const thead = el("thead");
    const hrow = el("tr");
    for (const col of [
      "Stage",
      "Repository / Crate",
      "Ref / Commit",
      "Action",
      "Worker",
      "Started",
      "Elapsed vs p50",
      "Output",
    ]) {
      hrow.append(el("th", undefined, col));
    }
    thead.append(hrow);

    const tbody = el("tbody");
    for (const entry of filteredActive) {
      const req = entry.request;
      const rowKey = `active:${entry.key}`;
      const isOpen = expandedRows.has(rowKey);
      const rowBaselineMs =
        resolveLatencyBaseline(baselines, {
          repo: req.repo ?? null,
          action: req.action ?? null,
        })?.p50Ms ?? null;
      const over = isOverTypical(entry.elapsedMs, rowBaselineMs);

      const tr = el("tr", `attest-row attest-active-row${over ? " attest-row-slow" : ""}`);
      tr.dataset["attestRow"] = rowKey;

      // Stage
      const tdStage = el("td", "attest-col-status");
      tdStage.dataset["label"] = "Stage";
      const stageCell = el("div", "attest-stage-cell");
      const stagePill = el(
        "span",
        "attest-badge attest-badge-active",
        stageDisplayLabel(req.stage),
      );
      stageCell.append(stagePill);
      if (req.stageElapsedS !== undefined) {
        stageCell.append(el("span", "attest-stage-elapsed", duration(req.stageElapsedS)));
      }
      tdStage.append(stageCell);

      // Repo / Crate
      const tdRepo = el("td", "attest-col-repo");
      tdRepo.dataset["label"] = "Repository";
      tdRepo.append(renderRepoCell(req.repo, req.crate, req.target, req.command));

      // Ref / Commit
      const tdRef = el("td", "attest-col-ref");
      tdRef.dataset["label"] = "Ref";
      tdRef.append(renderRefCell(req.branch, req.commit, req.kind));

      // Action (consistent with Completed: action + session ID)
      const tdAction = el("td", "attest-col-action");
      tdAction.dataset["label"] = "Action";
      const actionStack = el("div", "attest-cell-stack");
      actionStack.append(el("span", "attest-action-name", req.action ?? "attestation"));
      if (req.session !== undefined) {
        const sid = el("code", "attest-cell-sub attest-mono", shortSession(req.session));
        sid.title = `Session ${req.session}`;
        actionStack.append(sid);
      }
      tdAction.append(actionStack);

      // Worker (consistent with Completed: worker host + slot + CPU)
      const tdWorker = el("td", "attest-worker-col attest-col-worker");
      tdWorker.dataset["label"] = "Worker";
      const workerStack = el("div", "attest-cell-stack");
      workerStack.append(el("span", "attest-worker-name", entry.hostLabel));
      const workerMeta =
        req.slot !== undefined
          ? `slot ${String(req.slot)} · CPU ${pct(req.cpuPct)}`
          : `CPU ${pct(req.cpuPct)}`;
      workerStack.append(el("span", "attest-cell-sub", workerMeta));
      tdWorker.append(workerStack);

      // Started
      const tdStarted = el("td", "attest-num attest-col-time");
      tdStarted.dataset["label"] = "Started";
      tdStarted.append(renderTimeCell(entry.startedAtMs));

      // Elapsed vs p50
      const tdElapsed = el("td", "attest-col-dur");
      tdElapsed.dataset["label"] = "Elapsed";
      tdElapsed.append(durationBar(entry.elapsedMs, rowBaselineMs));

      // Output / Inspect button
      const tdOut = el("td", "attest-actions-cell attest-col-actions");
      tdOut.dataset["label"] = "Output";
      const lineCount = req.outputTail?.length ?? 0;
      const stderrCount = req.outputTail?.filter((l) => l.stream === "stderr").length ?? 0;
      const toggle = el(
        "button",
        "attest-inspect-btn",
        isOpen ? "Hide" : lineCount > 0 ? `Inspect (${String(lineCount)})` : "Inspect",
      );
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", String(isOpen));
      toggle.addEventListener("click", () => {
        if (expandedRows.has(rowKey)) expandedRows.delete(rowKey);
        else expandedRows.add(rowKey);
        renderAll();
      });
      tdOut.append(toggle);
      if (stderrCount > 0) {
        tdOut.append(el("span", "attest-stderr-chip", `${String(stderrCount)} err`));
      }

      tr.append(tdStage, tdRepo, tdRef, tdAction, tdWorker, tdStarted, tdElapsed, tdOut);
      tbody.append(tr);

      if (isOpen) {
        const detailTr = el("tr", "attest-detail-row");
        const detailTd = el("td");
        detailTd.colSpan = 8;
        detailTd.append(renderActiveInspector(entry, rowBaselineMs, stderrOnlySet, renderAll));
        detailTr.append(detailTd);
        tbody.append(detailTr);
      }
    }

    tbl.append(thead, tbody);
    scroll.append(tbl);
    children.push(scroll);
    activeSection.replaceChildren(...children);
  }

  function renderCompletedTable(
    allCompleted: readonly MergedCompletedRow[],
    filteredCompleted: readonly MergedCompletedRow[],
    baselines: LatencyBaselineIndex,
  ): void {
    const showSection = filter.view !== "active";
    completedSection.hidden = !showSection;
    if (!showSection) return;

    const head = el("div", "attest-panel-head");
    const left = el("div");
    const totalWindow = statsState.kind === "ok" ? statsState.stats.completed : allCompleted.length;
    left.append(
      el(
        "h3",
        undefined,
        `Completed attestations · Last 24 hours (${String(filteredCompleted.length)}${totalWindow > filteredCompleted.length ? ` of ${String(totalWindow)}` : ""})`,
      ),
      el(
        "p",
        "chart-desc",
        "Authoritative 24h completions from Signal merged with worker stdout/stderr snapshots. Baseline marker shows 24h p50.",
      ),
    );
    head.append(left);

    const children: HTMLElement[] = [head];

    if (statsState.kind === "loading" && allCompleted.length === 0) {
      const p = el("p", "empty", "Loading 24-hour attestation statistics…");
      p.setAttribute("role", "status");
      children.push(p);
      completedSection.replaceChildren(...children);
      return;
    }
    if (statsState.kind === "error" && allCompleted.length === 0) {
      const p = el(
        "p",
        "empty admin-failed",
        "Attestation statistics are unavailable from Signal.",
      );
      p.setAttribute("role", "status");
      children.push(p);
      completedSection.replaceChildren(...children);
      return;
    }
    if (filteredCompleted.length === 0) {
      const msg =
        allCompleted.length > 0
          ? "No completed attestations match the current filters."
          : "No completed attestations in this 24-hour period.";
      const p = el("p", "empty", msg);
      p.setAttribute("role", "status");
      children.push(p);
      completedSection.replaceChildren(...children);
      return;
    }

    const scroll = el("div", "ops-scroll");
    const tbl = el("table", "attest-table");
    const thead = el("thead");
    const hrow = el("tr");
    for (const col of [
      "Outcome",
      "Repository / Crate",
      "Ref / Commit",
      "Action",
      "Worker",
      "Started",
      "Ended",
      "Duration vs p50",
      "Stage Split",
      "Output",
    ]) {
      hrow.append(el("th", undefined, col));
    }
    thead.append(hrow);

    const tbody = el("tbody");
    for (const row of filteredCompleted) {
      const rowKey = `recent:${row.key}`;
      const isOpen = expandedRows.has(rowKey);
      const ok =
        row.outcomeKind === OUTCOME_KIND.OK || (row.outcomeKind === null && row.exitCode === 0);
      const isWorkerFault = row.outcomeKind === OUTCOME_KIND.WORKER_FAULT;
      const rowBaselineMs =
        resolveLatencyBaseline(baselines, { repo: row.repo, action: row.action })?.p50Ms ?? null;
      const over = isOverTypical(row.workerMs, rowBaselineMs);

      const tr = el(
        "tr",
        `attest-row attest-completed-row${isWorkerFault || (!ok && row.outcomeKind === null) ? " attest-row-fail" : over ? " attest-row-slow" : ""}${selectedChartKey === row.key ? " attest-row-selected" : ""}`,
      );
      tr.dataset["attestRow"] = rowKey;

      // Outcome
      const tdOutcome = el("td", "attest-col-status");
      tdOutcome.dataset["label"] = "Outcome";
      const outStack = el("div", "attest-cell-stack");
      const badgeSpec = outcomeBadgeSpec(row);
      const outcomeBadge = el("span", badgeSpec.className, badgeSpec.label);
      if (badgeSpec.title !== undefined) outcomeBadge.title = badgeSpec.title;
      outStack.append(outcomeBadge);
      if (row.source === "worker") {
        outStack.append(el("span", "attest-badge attest-badge-pending", "Syncing"));
      }
      tdOutcome.append(outStack);

      // Repo / Crate
      const tdRepo = el("td", "attest-col-repo");
      tdRepo.dataset["label"] = "Repository";
      tdRepo.append(renderRepoCell(row.repo, row.crate, row.target, row.action));

      // Ref / Commit
      const tdRef = el("td", "attest-col-ref");
      tdRef.dataset["label"] = "Ref";
      tdRef.append(renderRefCell(row.branch, row.commit));

      // Action
      const tdAction = el("td", "attest-col-action");
      tdAction.dataset["label"] = "Action";
      const actionStack = el("div", "attest-cell-stack");
      actionStack.append(el("span", "attest-action-name", row.action));
      const sid = el("code", "attest-cell-sub attest-mono", shortSession(row.session));
      sid.title = `Session ${row.session}`;
      actionStack.append(sid);
      tdAction.append(actionStack);

      // Worker
      const tdWorker = el("td", "attest-worker-col attest-col-worker");
      tdWorker.dataset["label"] = "Worker";
      const workerStack = el("div", "attest-cell-stack");
      workerStack.append(el("span", "attest-worker-name", row.worker));
      if (row.slot !== null) {
        workerStack.append(el("span", "attest-cell-sub", `slot ${String(row.slot)}`));
      }
      tdWorker.append(workerStack);

      // Started & Ended
      const tdStarted = el("td", "attest-num attest-col-time");
      tdStarted.dataset["label"] = "Started";
      tdStarted.append(renderTimeCell(row.startedAtMs));
      const tdEnded = el("td", "attest-num attest-col-time");
      tdEnded.dataset["label"] = "Ended";
      tdEnded.append(renderTimeCell(row.finishedAtMs));

      // Duration vs p50
      const tdDur = el("td", "attest-col-dur");
      tdDur.dataset["label"] = "Duration";
      tdDur.append(durationBar(row.workerMs, rowBaselineMs));

      // Stage split
      const tdSplit = el("td", "attest-col-split");
      tdSplit.dataset["label"] = "Stages";
      tdSplit.append(renderStageMicroBar(row));

      // Output / Inspect
      const tdOut = el("td", "attest-actions-cell attest-col-actions");
      tdOut.dataset["label"] = "Output";
      const lineCount = row.outputTail.length;
      const stderrCount = row.outputTail.filter((l) => l.stream === "stderr").length;
      const toggle = el(
        "button",
        "attest-inspect-btn",
        isOpen ? "Hide" : lineCount > 0 ? `Inspect (${String(lineCount)})` : "Inspect",
      );
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", String(isOpen));
      toggle.addEventListener("click", () => {
        if (expandedRows.has(rowKey)) {
          expandedRows.delete(rowKey);
          if (selectedChartKey === row.key) selectedChartKey = null;
        } else {
          expandedRows.add(rowKey);
          selectedChartKey = row.key;
        }
        renderAll();
      });
      tdOut.append(toggle);
      if (stderrCount > 0) {
        tdOut.append(el("span", "attest-stderr-chip", `${String(stderrCount)} err`));
      }

      tr.append(
        tdOutcome,
        tdRepo,
        tdRef,
        tdAction,
        tdWorker,
        tdStarted,
        tdEnded,
        tdDur,
        tdSplit,
        tdOut,
      );
      tbody.append(tr);

      if (isOpen) {
        const detailTr = el("tr", "attest-detail-row");
        const detailTd = el("td");
        detailTd.colSpan = 10;
        detailTd.append(renderCompletedInspector(row, rowBaselineMs, stderrOnlySet, renderAll));
        detailTr.append(detailTd);
        tbody.append(detailTr);
      }
    }

    tbl.append(thead, tbody);
    scroll.append(tbl);
    children.push(scroll);
    completedSection.replaceChildren(...children);
  }

  function pruneInteractiveState(
    active: readonly ActiveEntry[],
    completed: readonly MergedCompletedRow[],
  ): void {
    const validKeys = new Set<string>();
    for (const entry of active) validKeys.add(`active:${entry.key}`);
    for (const row of completed) validKeys.add(`recent:${row.key}`);
    for (const key of expandedRows) {
      if (!validKeys.has(key)) expandedRows.delete(key);
    }
    for (const key of stderrOnlySet) {
      if (!validKeys.has(key)) stderrOnlySet.delete(key);
    }
    if (selectedChartKey !== null && !validKeys.has(`recent:${selectedChartKey}`)) {
      selectedChartKey = null;
    }
  }

  function renderAll(): void {
    const evaluated = latestHosts.map((view) => evaluateHost(view, latestNow));
    const active = buildActiveEntries(evaluated, latestNow);
    const stats = statsState.kind === "ok" ? statsState.stats : null;
    const completed = mergeRecentCompleted(stats, evaluated);
    pruneInteractiveState(active, completed);
    const verdict = evaluateSystemHealth(statsState.kind, stats, evaluated, active, completed);
    const { baselines } = verdict;

    updateFilterOptions(active, completed);
    const filteredActive = active.filter((entry) => matchesActive(entry, baselines));
    const filteredCompleted = completed.filter((row) => matchesCompleted(row, baselines));

    renderHeader(evaluated, verdict);
    renderVerdict(verdict);
    renderKpiCards(stats, evaluated, active, verdict);
    renderChartPanel(stats, completed, baselines);
    renderPipelinePanel(stats, evaluated, active);
    renderActiveTable(evaluated, active, filteredActive, baselines);
    renderCompletedTable(completed, filteredCompleted, baselines);
  }

  const DistributionSchema = v.object({
    p50: v.nullable(v.number()),
    p95: v.nullable(v.number()),
  });

  const CompletedAttestationSchema = v.object({
    worker: v.string(),
    session: v.string(),
    action: v.string(),
    target: v.nullable(v.string()),
    repo: v.optional(v.nullable(v.string()), null),
    branch: v.optional(v.nullable(v.string()), null),
    commit: v.optional(v.nullable(v.string()), null),
    exit_code: v.number(),
    outcome_kind: v.optional(
      v.nullable(v.picklist(["ok", "command_failed", "worker_fault"])),
      null,
    ),
    started_unix_ms: v.number(),
    finished_unix_ms: v.optional(v.nullable(v.number()), null),
    worker_ms: v.number(),
    command_ms: v.number(),
    publication_ms: v.number(),
    lock_ms: v.optional(v.nullable(v.number()), null),
    preparation_ms: v.optional(v.nullable(v.number()), null),
    postprocessing_ms: v.optional(v.nullable(v.number()), null),
  });

  const AttestationStatsSchema = v.object({
    completed: v.number(),
    succeeded: v.number(),
    failed: v.number(),
    worker_faults: v.optional(v.nullable(v.number()), null),
    command_failures: v.optional(v.nullable(v.number()), null),
    worker_ms: DistributionSchema,
    command_ms: DistributionSchema,
    publication_ms: DistributionSchema,
    lock_ms: v.optional(v.nullable(DistributionSchema), null),
    preparation_ms: v.optional(v.nullable(DistributionSchema), null),
    postprocessing_ms: v.optional(v.nullable(DistributionSchema), null),
    recent: v.optional(v.array(CompletedAttestationSchema), []),
  });

  const isCancelled = (signal: AbortSignal): boolean => signal.aborted || disposed;

  async function refreshStats(): Promise<void> {
    if (disposed) return;
    await statsTask.run(async (signal) => {
      if (statsState.kind !== "ok") {
        statsState = { kind: "loading" };
        renderAll();
      }
      try {
        const response = await fetchWithTimeout("/api/attestation-stats", { signal });
        if (isCancelled(signal)) return;
        if (!response.ok) throw new Error("Attestation statistics unavailable");
        const stats: Stats = await readResponseJsonValidated(
          response,
          AttestationStatsSchema,
          "/api/attestation-stats",
        );
        if (isCancelled(signal)) return;
        statsState = { kind: "ok", stats };
      } catch {
        if (isCancelled(signal)) return;
        statsState = { kind: "error" };
      }
      if (!isCancelled(signal)) renderAll();
    }, "abort-previous");
  }

  function updateLive(hosts: readonly HostAttestationView[], now: number): void {
    if (disposed) return;
    if (panel.isConnected) wasConnected = true;
    latestHosts = hosts;
    latestNow = now;
    const currentKeys = new Set<string>();
    for (const view of hosts) {
      const ev = evaluateHost(view, now);
      for (const req of ev.freshAttestation?.requests ?? []) {
        currentKeys.add(activeEntryKey(view.id, req));
      }
    }
    let finishedAny = false;
    for (const prev of previousActiveKeys) {
      if (!currentKeys.has(prev)) {
        finishedAny = true;
        break;
      }
    }
    previousActiveKeys = currentKeys;
    renderAll();
    if (finishedAny) {
      void refreshStats();
      clearFollowupTimer();
      if (panel.hidden === false && !document.hidden && (!wasConnected || panel.isConnected)) {
        followupTimer = window.setTimeout(() => {
          followupTimer = undefined;
          if (
            disposed ||
            panel.hidden !== false ||
            document.hidden ||
            (wasConnected && !panel.isConnected)
          ) {
            return;
          }
          void refreshStats();
        }, OUTBOX_FOLLOWUP_MS);
      }
    }
  }

  function onHide(): void {
    clearFollowupTimer();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clearFollowupTimer();
    clearSearchDebounce();
    statsTask.dispose();
    hiddenObserver.disconnect();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pagehide", dispose);
  }

  window.addEventListener("pagehide", dispose);

  void refreshStats();
  return { updateLive, refreshStats, onHide, dispose };
}
