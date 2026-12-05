import * as v from "valibot";

import { readResponseJsonValidated } from "./api-validate";
import { FilterBar, type FacetKey } from "./app/attestations/filter-bar";
import { PipelinePanel } from "./app/attestations/pipeline-panel";
import { KpiCards, SummaryHeader, VerdictBanner } from "./app/attestations/summary";
import { PANEL, PANEL_DESC, PANEL_HEAD, PANEL_TITLE } from "./app/attestations/styles";
import { fleetRows, kpiSpecs, stageRows, type ViewFilter } from "./app/attestations/summary-model";
import { ActiveTable, CompletedTable, type RowState } from "./app/attestations/tables";
import {
  filterOptions,
  type FilterState,
  isViewFilter,
  matchesActive,
  matchesCompleted,
} from "./app/attestations/tables-model";
import { mountIsland } from "./app/island";
import { FILTERS_BASE, STAT_CARDS } from "./app/ui/dashboard";
import { fetchWithTimeout, SingleFlightTask } from "./async-runtime";
import { renderLatencyChart } from "./attestation-chart";
import { qs } from "./git-ops-dom";
import {
  type ActiveEntry,
  activeEntryKey,
  buildActiveEntries,
  type CompletedAttestation,
  type Distribution,
  type EvaluatedHost,
  evaluateHost,
  evaluateSystemHealth,
  type HostAttestationView,
  type LatencyBaselineIndex,
  latencyPrecise,
  type MergedCompletedRow,
  mergeRecentCompleted,
  type OutcomeKind,
  resolveLatencyBaseline,
  type Stats,
  type SystemHealthVerdict,
} from "./attestation-model";
import { formatTimeZoneLabel } from "./time";

export type { CompletedAttestation, Distribution, HostAttestationView, OutcomeKind, Stats };

export interface AttestationPanelHandle {
  updateLive(hosts: readonly HostAttestationView[], now: number): void;
  refreshStats(): Promise<void>;
  onHide(): void;
  dispose(): void;
}

const OUTBOX_FOLLOWUP_MS = 6000;
const SEARCH_DEBOUNCE_MS = 150;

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

export function mountAttestationStats(panel: HTMLElement): AttestationPanelHandle {
  const section = el("section", "flex min-w-0 flex-col gap-3.5");
  const headerBar = el("div", "flex flex-wrap items-end justify-between gap-3");
  const verdictBox = el("div");
  const cardsBox = el("div", STAT_CARDS);
  cardsBox.dataset["attest"] = "cards";
  const diagGrid = el(
    "div",
    "grid min-w-0 grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] gap-3.5 laptop:grid-cols-[minmax(0,1fr)]",
  );
  const chartCard = el("section", PANEL);
  const pipelineCard = el("section", PANEL);
  diagGrid.append(chartCard, pipelineCard);

  const controls = el(
    "div",
    `${FILTERS_BASE} mt-0.5 mb-0 compact:grid compact:grid-cols-[repeat(2,minmax(0,1fr))] compact:gap-2`,
  );

  const tablesWrap = el("div", "flex flex-col gap-3.5");
  const activeSection = el("section", PANEL);
  const completedSection = el("section", PANEL);
  tablesWrap.append(activeSection, completedSection);

  section.append(headerBar, verdictBox, cardsBox, diagGrid, controls, tablesWrap);
  panel.replaceChildren(section);
  const header = mountIsland(headerBar, SummaryHeader);
  const verdictBanner = mountIsland(verdictBox, VerdictBanner);
  const cards = mountIsland(cardsBox, KpiCards);
  const pipeline = mountIsland(pipelineCard, PipelinePanel);
  const filterBar = mountIsland(controls, FilterBar);
  const activeTable = mountIsland(activeSection, ActiveTable);
  const completedTable = mountIsland(completedSection, CompletedTable);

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

  let clearRevision = 0;

  function setFacet(key: FacetKey, value: string): void {
    if (key !== "view") filter[key] = value;
    else if (isViewFilter(value)) filter.view = value;
    else return;
    renderAll();
  }

  function onSearchInput(text: string): void {
    clearSearchDebounce();
    const nextQuery = text.trim().toLowerCase();
    searchDebounceTimer = window.setTimeout(() => {
      searchDebounceTimer = undefined;
      if (disposed) return;
      if (filter.query !== nextQuery) {
        filter.query = nextQuery;
        renderAll();
      }
    }, SEARCH_DEBOUNCE_MS);
  }

  function clearFilters(): void {
    clearSearchDebounce();
    Object.assign(filter, { view: "all", repo: "", worker: "", action: "", query: "" });
    clearRevision += 1;
    renderAll();
  }

  const rowState: RowState = {
    expanded: expandedRows,
    stderrOnly: stderrOnlySet,
    onToggleRow: (rowKey) => {
      const chartKey = rowKey.startsWith("recent:") ? rowKey.slice("recent:".length) : null;
      if (expandedRows.delete(rowKey)) {
        if (selectedChartKey === chartKey) selectedChartKey = null;
      } else {
        expandedRows.add(rowKey);
        if (chartKey !== null) selectedChartKey = chartKey;
      }
      renderAll();
    },
    onStderrOnly: (rowKey, stderrOnly) => {
      if (stderrOnly) stderrOnlySet.add(rowKey);
      else stderrOnlySet.delete(rowKey);
      renderAll();
    },
  };

  function toggleView(view: ViewFilter): void {
    filter.view = filter.view === view ? "all" : view;
    renderAll();
  }

  function renderSummary(
    stats: Stats | null,
    evaluated: readonly EvaluatedHost[],
    active: readonly ActiveEntry[],
    verdict: SystemHealthVerdict,
  ): void {
    header.render({
      reporting: verdict.reportingWorkers,
      workers: evaluated.length,
      loading: statsState.kind === "loading",
      onRefresh: () => void refreshStats(),
    });
    verdictBanner.render({ verdict });
    cards.render({
      specs: kpiSpecs({ stats, statsKind: statsState.kind, evaluated, active, verdict }),
      view: filter.view,
      onToggleView: toggleView,
    });
    pipeline.render({
      stages: stageRows(stats, active),
      fleet: fleetRows(evaluated, latestNow),
    });
  }

  function renderChartPanel(
    stats: Stats | null,
    completed: readonly MergedCompletedRow[],
    baselines: LatencyBaselineIndex,
  ): void {
    const head = el("div", PANEL_HEAD);
    const left = el("div", "min-w-0");
    left.append(
      el("h3", PANEL_TITLE, "24h Completion Duration & Stage Breakdown"),
      el(
        "p",
        PANEL_DESC,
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
          "pill flex-none tabular-nums",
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

  function renderTables(
    evaluated: readonly EvaluatedHost[],
    active: readonly ActiveEntry[],
    completed: readonly MergedCompletedRow[],
    baselines: LatencyBaselineIndex,
  ): void {
    filterBar.render({
      filter,
      options: filterOptions(active, completed),
      clearRevision,
      onFacet: setFacet,
      onSearch: onSearchInput,
      onClear: clearFilters,
    });

    activeSection.hidden = filter.view === "completed" || filter.view === "failed";
    if (!activeSection.hidden) {
      activeTable.render({
        all: active,
        filtered: active.filter((entry) => matchesActive(entry, filter, baselines)),
        workers: evaluated.length,
        reporting: evaluated.filter((host) => host.state === "reporting").length,
        baselines,
        rows: rowState,
      });
    }

    completedSection.hidden = filter.view === "active";
    if (!completedSection.hidden) {
      completedTable.render({
        all: completed,
        filtered: completed.filter((row) => matchesCompleted(row, filter, baselines)),
        statsKind: statsState.kind,
        totalWindow: statsState.kind === "ok" ? statsState.stats.completed : completed.length,
        baselines,
        selectedKey: selectedChartKey,
        rows: rowState,
      });
    }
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

    renderSummary(stats, evaluated, active, verdict);
    renderChartPanel(stats, completed, baselines);
    renderTables(evaluated, active, completed, baselines);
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
    header.unmount();
    verdictBanner.unmount();
    cards.unmount();
    pipeline.unmount();
    filterBar.unmount();
    activeTable.unmount();
    completedTable.unmount();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pagehide", dispose);
  }

  window.addEventListener("pagehide", dispose);

  void refreshStats();
  return { updateLive, refreshStats, onHide, dispose };
}
