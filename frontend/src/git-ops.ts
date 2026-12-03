import { fetchValidatedJson } from "./api-validate";
import { mountTabs } from "./dashboard-tabs";
import { node, qsa } from "./git-ops-dom";
import { mountFleetPolicy } from "./git-ops-fleet";
import { mountGitOpsHistory } from "./git-ops-history";
import { collapseCompleted, expandArriving, markCompleted } from "./git-ops-job-motion";
import { createPoller } from "./git-ops-poller";
import { MAX_HEARTBEAT_AGE_S, type GroupingMode } from "./git-ops-view";
import { attachSearchShortcut, createFilterBar } from "./git-ops/filters";
import { renderKpiCards } from "./git-ops/kpi-cards";
import { renderActivityView } from "./git-ops/running-table";
import { JobsFeedSchema, type JobsFeed } from "./git-ops/schemas";
import {
  createGroupDisclosureState,
  jobKey,
  persistGroupMode,
  type AsyncFeedState,
} from "./git-ops/state";
import styles from "./git-ops.module.css";
import { UpdateGate } from "./live-dom";
import { formatRelativeAge } from "./time";

const POLL_MS = 10_000;
const COMPLETION_HOLD_MS = 900;

const VIEW_TO_TAB: Readonly<Record<string, string>> = {
  jobs: "gitops-jobs",
  fleet: "gitops-hosts",
  audit: "gitops-audit",
};
const TAB_TO_VIEW: Readonly<Record<string, string>> = {
  "gitops-jobs": "jobs",
  "gitops-hosts": "fleet",
  "gitops-audit": "audit",
};

export interface GitOpsOptions {
  readonly isPaused?: () => boolean;
}

export interface GitOpsHandle {
  notify(): void;
}

function buildStatusNotices(data: JobsFeed): string[] {
  const notices: string[] = [];
  if (data.observed_at === null) {
    notices.push("Waiting for the GitHub Actions collector.");
  } else if (data.now - data.observed_at > 360) {
    notices.push("Collector data is stale. Showing the last snapshot.");
  }
  if (data.limited_repositories.length > 0) {
    notices.push(
      `${String(data.limited_repositories.length)} of ${String(data.repositories.length)} repositories have stale or incomplete data.`,
    );
  }
  if (data.hosts?.some((host) => host.age_s <= MAX_HEARTBEAT_AGE_S) !== true) {
    notices.push("Signal host capacity is unavailable.");
  }
  return notices;
}

function updateJobsTabLabel(jobsTab: Element | null, data: JobsFeed): void {
  if (jobsTab === null) return;
  const active = data.filtered_summary ?? data.summary;
  const count = active.running + active.queued;
  const total = data.summary.running + data.summary.queued;
  if (data.observed_at === null) {
    jobsTab.textContent = "Jobs";
  } else if (data.filtered_summary !== null) {
    jobsTab.textContent = `Jobs ${String(count)}/${String(total)}`;
  } else {
    jobsTab.textContent = `Jobs ${String(count)}`;
  }
}

function buildGitOpsShell(root: HTMLElement): {
  readonly jobsPanel: HTMLElement;
  readonly hostsPanel: HTMLElement;
  readonly historyPanel: HTMLElement;
  readonly freshness: HTMLElement;
  readonly jobsTab: Element | null;
} {
  const section = node("section");
  section.className = styles.gitOps;
  const jobsPanel = node("div");
  jobsPanel.className = styles.opsJobsPanel;
  const hostsPanel = node("div");
  const historyPanel = node("div");
  const freshness = node("span");
  freshness.className = styles.opsStatus;

  const initialView = new URL(window.location.href).searchParams.get("view") ?? "jobs";
  const initialTabId = VIEW_TO_TAB[initialView] ?? "gitops-jobs";
  const nav = mountTabs(
    [
      { id: "gitops-jobs", label: "Jobs", panel: jobsPanel },
      { id: "gitops-hosts", label: "Fleet policy", panel: hostsPanel },
      { id: "gitops-audit", label: "Audit", panel: historyPanel },
    ],
    node("div"),
    {
      initialId: initialTabId,
      onSelect: (id) => {
        freshness.hidden = id !== "gitops-jobs";
        const url = new URL(window.location.href);
        const slug = TAB_TO_VIEW[id] ?? "jobs";
        if (slug === "jobs") url.searchParams.delete("view");
        else url.searchParams.set("view", slug);
        window.history.replaceState(window.history.state, "", url);
      },
    },
  );
  freshness.hidden = initialTabId !== "gitops-jobs";
  nav.classList.add(styles.opsNav);
  nav.querySelector('[role="tablist"]')?.setAttribute("aria-label", "GitOps views");
  const jobsTab = nav.querySelector("#tab-gitops-jobs");
  nav.append(freshness);
  section.append(node("h2", "GitOps"), nav, jobsPanel, hostsPanel, historyPanel);
  root.append(section);
  return { jobsPanel, hostsPanel, historyPanel, freshness, jobsTab };
}

function collectExitingRows(
  activity: HTMLElement,
  data: JobsFeed,
): { readonly previous: Set<string>; readonly exiting: HTMLTableRowElement[] } {
  const running = new Set(data.jobs.filter((job) => job.state === "running").map(jobKey));
  const completions = new Map(data.completions.map((job) => [jobKey(job), job.conclusion]));
  const exiting: HTMLTableRowElement[] = [];
  const previous = new Set<string>();
  for (const row of qsa(activity, "tr[data-running-job]", HTMLTableRowElement)) {
    const key = row.dataset["runningJob"] ?? "";
    previous.add(key);
    if (
      row.classList.contains(styles.opsJobSuccess) ||
      row.classList.contains(styles.opsJobEnded)
    ) {
      continue;
    }
    const conclusion = completions.get(key);
    if (conclusion === undefined || running.has(key)) continue;
    markCompleted(row, conclusion);
    exiting.push(row);
  }
  return { previous, exiting };
}

class GitOpsController implements GitOpsHandle {
  private readonly root: HTMLElement;
  private readonly isPaused: () => boolean;
  private readonly freshness: HTMLElement;
  private readonly jobsTab: Element | null;
  private readonly fleet: ReturnType<typeof mountFleetPolicy>;
  private readonly history: ReturnType<typeof mountGitOpsHistory>;
  private readonly status = node("p", "Loading GitHub Actions jobs…");
  private readonly holdNotice = node("p");
  private readonly cards = node("div");
  private readonly activity = node("div");
  private readonly gate: UpdateGate;
  private readonly filterBar: ReturnType<typeof createFilterBar>;
  private readonly jobsPoller: ReturnType<typeof createPoller>;
  private readonly disclosure = createGroupDisclosureState(window.location.href);
  private feedState: AsyncFeedState<JobsFeed> = { kind: "idle" };
  private debounce: number | undefined;
  private pendingCollapseTimer: number | undefined;
  private collapsing = false;
  private queuedFeed: { readonly data: JobsFeed; readonly version: number } | null = null;
  private motionController: AbortController | null = null;
  private motionEpoch = 0;
  private filterVersion = 0;
  private renderedVersion = -1;

  constructor(root: HTMLElement, mountOptions?: GitOpsOptions) {
    this.root = root;
    this.isPaused = mountOptions?.isPaused ?? ((): boolean => false);
    const shell = buildGitOpsShell(root);
    this.freshness = shell.freshness;
    this.jobsTab = shell.jobsTab;
    this.fleet = mountFleetPolicy(shell.hostsPanel, { isPaused: this.isPaused });
    this.history = mountGitOpsHistory(shell.historyPanel, { isPaused: this.isPaused });
    this.status.className = styles.opsStatus;
    this.status.setAttribute("role", "status");
    this.holdNotice.className = `${styles.opsStatus} ${styles.opsHold}`;
    this.holdNotice.setAttribute("role", "status");
    this.holdNotice.hidden = true;
    this.cards.className = "ops-cards";
    this.gate = new UpdateGate(this.activity, document, (deferred) => {
      this.holdNotice.hidden = !deferred;
      this.holdNotice.textContent = deferred
        ? "Updates paused while hovering — move cursor away to refresh"
        : "";
    });
    this.filterBar = createFilterBar(
      () => this.currentFeed(),
      () => {
        this.scheduleFilterRefresh();
      },
    );
    shell.jobsPanel.append(
      this.status,
      this.holdNotice,
      this.cards,
      this.filterBar.element,
      this.activity,
    );
    this.filterBar.readFromUrl(null);
    this.jobsPoller = createPoller({
      panel: shell.jobsPanel,
      intervalMs: POLL_MS,
      isPaused: this.isPaused,
      run: (signal) => this.refresh(signal),
    });
    this.bindGlobalListeners(shell.jobsPanel);
  }

  private currentFeed(): JobsFeed | null {
    return this.feedState.kind === "ready" || this.feedState.kind === "stale"
      ? this.feedState.data
      : null;
  }

  private cancelMotion(): void {
    this.motionEpoch += 1;
    this.collapsing = false;
    this.queuedFeed = null;
    window.clearTimeout(this.pendingCollapseTimer);
    this.pendingCollapseTimer = undefined;
    this.motionController?.abort();
    this.motionController = null;
  }

  private scheduleFilterRefresh(): void {
    this.filterBar.writeToUrl();
    this.disclosure.showQueue = false;
    this.filterVersion += 1;
    this.cancelMotion();
    this.jobsPoller.abort();
    window.clearTimeout(this.debounce);
    this.debounce = window.setTimeout(() => {
      this.jobsPoller.triggerNow({ abortInFlight: true, ignorePause: true });
    }, 200);
  }

  private rerenderActivity(): void {
    renderActivityView(this.activity, {
      feed: this.currentFeed(),
      statusFilter: this.filterBar.statusValue(),
      hasActiveQuery: this.filterBar.query().size > 0,
      state: this.disclosure,
      onSetGroupMode: (next: GroupingMode) => {
        if (this.disclosure.groupMode === next) return;
        this.disclosure.groupMode = next;
        persistGroupMode(next);
        this.rerenderActivity();
      },
      onRerender: () => {
        this.rerenderActivity();
      },
    });
  }

  private renderFeed(data: JobsFeed): void {
    const selection = this.filterBar.query();
    this.feedState = { kind: "ready", data };
    this.renderedVersion = this.filterVersion;
    updateJobsTabLabel(this.jobsTab, data);
    this.filterBar.syncFromFeed(data, selection);
    renderKpiCards(this.cards, data, this.filterBar.statusValue(), (nextStatus) => {
      this.filterBar.setStatus(nextStatus);
      this.scheduleFilterRefresh();
    });
    this.rerenderActivity();
  }

  private renderUpdate(data: JobsFeed, version: number): void {
    if (version !== this.filterVersion) return;
    // Coalesce incoming SSE/poll refreshes while a completion collapse is in
    // flight instead of aborting the collapse and starving renderFeed().
    if (this.collapsing) {
      this.queuedFeed = { data, version };
      return;
    }
    this.cancelMotion();
    const animate =
      document.visibilityState === "visible" &&
      this.renderedVersion === version &&
      typeof this.currentFeed()?.observed_at === "number" &&
      this.activity.getClientRects().length > 0;
    const { previous, exiting } = animate
      ? collectExitingRows(this.activity, data)
      : { previous: new Set<string>(), exiting: [] };
    const motion = animate ? new AbortController() : null;
    this.motionController = motion;
    const epoch = this.motionEpoch;
    const renderNext = (): void => {
      this.collapsing = false;
      const latest = this.queuedFeed?.version === version ? this.queuedFeed.data : data;
      this.queuedFeed = null;
      if (
        version !== this.filterVersion ||
        epoch !== this.motionEpoch ||
        motion?.signal.aborted === true
      ) {
        return;
      }
      this.renderFeed(latest);
      if (animate && motion !== null && document.visibilityState === "visible") {
        const arriving = qsa(this.activity, "tr[data-running-job]", HTMLTableRowElement).filter(
          (row) => !previous.has(row.dataset["runningJob"] ?? ""),
        );
        void expandArriving(arriving, motion.signal);
      }
    };
    if (exiting.length === 0) {
      renderNext();
      return;
    }
    this.collapsing = true;
    this.pendingCollapseTimer = window.setTimeout(() => {
      this.pendingCollapseTimer = undefined;
      if (
        version !== this.filterVersion ||
        epoch !== this.motionEpoch ||
        motion?.signal.aborted === true
      ) {
        this.collapsing = false;
        this.queuedFeed = null;
        return;
      }
      void collapseCompleted(exiting, motion?.signal).then(renderNext);
    }, COMPLETION_HOLD_MS);
  }

  private async refresh(signal: AbortSignal): Promise<void> {
    const version = this.filterVersion;
    if (this.feedState.kind === "idle") this.feedState = { kind: "loading" };
    try {
      const data = await fetchValidatedJson(
        `/api/git-ops/jobs?${this.filterBar.query().toString()}`,
        JobsFeedSchema,
        { signal },
        "/api/git-ops/jobs",
      );
      if (signal.aborted) return;
      this.freshness.textContent =
        data.observed_at === null
          ? "Syncing latest snapshot…"
          : `Collector updated ${formatRelativeAge(data.now - data.observed_at)}`;
      const notices = buildStatusNotices(data);
      this.status.textContent = notices.join(" ");
      this.status.hidden = notices.length === 0;
      this.gate.run(() => {
        this.renderUpdate(data, version);
      });
    } catch {
      if (signal.aborted) return;
      const existing = this.currentFeed();
      const message =
        existing === null
          ? "Jobs could not be loaded. Retrying…"
          : "Jobs could not be refreshed. Showing the last successful update.";
      this.feedState =
        existing === null
          ? { kind: "error", error: message }
          : { kind: "stale", data: existing, error: message };
      this.status.hidden = false;
      this.status.textContent = message;
    }
  }

  private bindGlobalListeners(jobsPanel: HTMLElement): void {
    const onPopState = (): void => {
      if (!this.root.isConnected) {
        window.removeEventListener("popstate", onPopState);
        return;
      }
      const before = this.filterBar.query().toString();
      this.filterBar.readFromUrl(this.currentFeed());
      if (this.filterBar.query().toString() !== before) {
        this.filterBar.writeToUrl();
        this.jobsPoller.triggerNow({ abortInFlight: true, ignorePause: true });
      }
    };
    window.addEventListener("popstate", onPopState);
    attachSearchShortcut(this.root, jobsPanel, () => {
      this.filterBar.focusSearch();
    });
    const onVisibilityCancelMotion = (): void => {
      if (!this.root.isConnected) {
        this.cancelMotion();
        document.removeEventListener("visibilitychange", onVisibilityCancelMotion);
        return;
      }
      if (document.visibilityState !== "visible") this.cancelMotion();
    };
    document.addEventListener("visibilitychange", onVisibilityCancelMotion);
  }

  notify(): void {
    if (!this.root.isConnected || document.visibilityState !== "visible") return;
    if (this.root.closest("[hidden]") !== null || this.isPaused()) return;
    this.jobsPoller.notify();
    this.fleet.notify();
    this.history.notify();
  }
}

export function mountGitOps(root: HTMLElement, mountOptions?: GitOpsOptions): GitOpsHandle {
  return new GitOpsController(root, mountOptions);
}
