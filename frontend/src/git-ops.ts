import { parseStreamVersion, type StreamVersion } from "./api";
import { validateJsonValue } from "./api-validate";
import { createActivityIsland, type ActivityIsland } from "./app/git-ops/activity-island";
import {
  DashboardHistoryController,
  type GitOpsViewSlug,
  type HistoryChangeEvent,
} from "./dashboard-history";
import type { TabsController } from "./dashboard-tabs";
import { node } from "./git-ops-dom";
import { mountFleetPolicy } from "./git-ops-fleet";
import { mountGitOpsHistory } from "./git-ops-history";
import { createPoller } from "./git-ops-poller";
import type { GroupingMode, QuickSlotsInput } from "./git-ops-view";
import { attachSearchShortcut, createFilterBar } from "./git-ops/filters";
import { fetchJobsFeed, isStaleJobsFeed } from "./git-ops/jobs-api";
import { renderKpiCards, syncKpiCardPressed, type KpiCardAction } from "./git-ops/kpi-cards";
import { JobMotionCoordinator } from "./git-ops/motion-driver";
import { JobsFeedSchema, type JobsFeed } from "./git-ops/schemas";
import { buildGitOpsShell, renderFreshnessPill } from "./git-ops/shell";
import { renderStatusNoticesBanner } from "./git-ops/stale-banner";
import {
  collectActiveDisclosureKeys,
  createGroupDisclosureState,
  formatJobsTabLabel,
  pruneDisclosureState,
  VIEW_TO_TAB,
  type AsyncFeedState,
} from "./git-ops/state";
import styles from "./git-ops.module.css";
import { UpdateGate } from "./live-dom";

const POLL_MS = 10_000;

export interface GitOpsOptions {
  readonly isPaused?: () => boolean;
  readonly history?: DashboardHistoryController;
  readonly artifactCacheElement?: HTMLElement;
  readonly getQuickSlots?: () => QuickSlotsInput | null;
}

export interface GitOpsHandle {
  notify(streamVersion?: string | null): void;
  applySnapshot(payload: unknown, version: StreamVersion): void;
  refreshSlots(): void;
  dispose(): void;
}

function disposeIfSupported(target: object): void {
  const dispose: unknown = Reflect.get(target, "dispose");
  if (typeof dispose === "function") Reflect.apply(dispose, target, []);
}

class GitOpsController implements GitOpsHandle {
  private readonly root: HTMLElement;
  private readonly isPaused: () => boolean;
  private readonly getQuickSlots: () => QuickSlotsInput | null;
  private readonly history: DashboardHistoryController;
  private readonly ownsHistory: boolean;
  private readonly freshness: HTMLElement;
  private readonly jobsTab: HTMLElement | null;
  private readonly subTabs: TabsController | null;
  private readonly fleet: ReturnType<typeof mountFleetPolicy>;
  private readonly historyPanel: ReturnType<typeof mountGitOpsHistory>;
  private readonly statusWrap = node("div");
  private readonly holdNotice = node("p");
  private readonly cards = node("div");
  private readonly activity = node("div");
  private readonly activityView: ActivityIsland;
  private readonly motion: JobMotionCoordinator;
  private readonly gate: UpdateGate;
  private readonly filterBar: ReturnType<typeof createFilterBar>;
  private readonly jobsPoller: ReturnType<typeof createPoller>;
  private readonly disclosure = createGroupDisclosureState(window.location.href);
  private readonly cleanups: (() => void)[] = [];
  private feedState: AsyncFeedState<JobsFeed> = { kind: "idle" };
  private activeView: GitOpsViewSlug;
  private debounce: number | undefined;
  private disposed = false;
  private animateNextSwap = false;
  private filterVersion = 0;
  private streamVersion: StreamVersion | null = null;
  private feedVersion: StreamVersion | null = null;
  private renderedVersion = -1;

  constructor(root: HTMLElement, mountOptions?: GitOpsOptions) {
    this.root = root;
    this.isPaused = mountOptions?.isPaused ?? ((): boolean => false);
    this.getQuickSlots = mountOptions?.getQuickSlots ?? ((): QuickSlotsInput | null => null);
    this.ownsHistory = mountOptions?.history === undefined;
    this.history = mountOptions?.history ?? new DashboardHistoryController();
    const initialRoute = this.history.currentRoute();
    this.activeView = initialRoute.gitOpsView;
    const shell = buildGitOpsShell(root, this.activeView, (slug) => {
      this.activeView = slug;
      this.syncRoute("push");
    });
    this.freshness = shell.freshness;
    this.jobsTab = shell.jobsTab;
    this.subTabs = shell.subTabs;
    this.fleet = mountFleetPolicy(shell.hostsPanel, { isPaused: this.isPaused });
    this.historyPanel = mountGitOpsHistory(shell.historyPanel, { isPaused: this.isPaused });
    this.activityView = createActivityIsland(this.activity, this.disclosure);
    this.motion = new JobMotionCoordinator(this.activity, this.activityView.markCompleted);
    this.statusWrap.append(node("p", "Loading GitHub Actions jobs…"));
    this.holdNotice.className = `${styles.opsStatus} ${styles.opsHold}`;
    this.holdNotice.setAttribute("role", "status");
    this.holdNotice.hidden = true;
    this.cards.className = "ops-cards";
    this.cards.dataset["opsRegion"] = "kpi";
    this.statusWrap.dataset["opsRegion"] = "status";
    this.activity.dataset["opsRegion"] = "activity";
    this.gate = new UpdateGate(this.activity, document, (deferred) => {
      this.holdNotice.hidden = !deferred;
      this.holdNotice.textContent = deferred
        ? "Updates paused while hovering — move cursor away to refresh"
        : "";
    });
    this.filterBar = createFilterBar(
      () => this.currentFeed(),
      (source) => {
        const isSearch = source === "search";
        this.scheduleFilterRefresh(isSearch ? "replace" : "push", isSearch ? 200 : 0);
      },
    );
    shell.jobsPanel.append(
      this.statusWrap,
      this.holdNotice,
      this.cards,
      this.filterBar.element,
      this.activity,
    );
    if (mountOptions?.artifactCacheElement !== undefined) {
      shell.jobsPanel.append(mountOptions.artifactCacheElement);
    }
    this.filterBar.readFromParams(initialRoute.params, null);
    this.jobsPoller = createPoller({
      panel: shell.jobsPanel,
      intervalMs: POLL_MS,
      isPaused: this.isPaused,
      run: (signal) => this.refresh(signal),
    });
    this.bindGlobalListeners(shell.jobsPanel);
  }

  private buildRouteParams(): URLSearchParams {
    const params = this.filterBar.query();
    if (this.disclosure.groupMode === "org") params.set("group", "org");
    return params;
  }

  private syncRoute(mode: "push" | "replace"): void {
    this.filterBar.writeToUrl();
    this.history.navigate(
      { tab: "git-ops", gitOpsView: this.activeView, params: this.buildRouteParams() },
      mode,
    );
  }

  private currentFeed(): JobsFeed | null {
    return this.feedState.kind === "ready" || this.feedState.kind === "stale"
      ? this.feedState.data
      : null;
  }

  private clearDebounce(): void {
    window.clearTimeout(this.debounce);
    this.debounce = undefined;
  }

  private scheduleFilterRefresh(historyMode: "push" | "replace" = "push", delayMs = 200): void {
    if (this.disposed) return;
    this.syncRoute(historyMode);
    syncKpiCardPressed(this.cards, this.filterBar.statusValue());
    this.disclosure.showQueue = false;
    this.animateNextSwap = true;
    this.filterVersion += 1;
    this.motion.cancel();
    this.jobsPoller.abort();
    this.clearDebounce();
    this.activity.classList.add(styles.opsActivityLoading);
    if (delayMs <= 0) {
      this.jobsPoller.triggerNow({ abortInFlight: true, ignorePause: true });
      return;
    }
    this.debounce = window.setTimeout(() => {
      this.debounce = undefined;
      if (!this.disposed) this.jobsPoller.triggerNow({ abortInFlight: true, ignorePause: true });
    }, delayMs);
  }

  private handleKpiAction(action: KpiCardAction): void {
    if (action.kind === "open_fleet") {
      this.activeView = "fleet";
      this.freshness.hidden = true;
      this.subTabs?.selectById("gitops-hosts", { notify: false, direction: "forward" });
      this.syncRoute("push");
      this.fleet.notify();
      return;
    }
    if (action.kind === "focus_queue") {
      this.disclosure.collapsed.clear();
      this.disclosure.showQueue = true;
      const next = this.filterBar.statusValue() === "queued" ? "active" : "queued";
      this.filterBar.setStatus(next);
      this.scheduleFilterRefresh("push", 0);
      return;
    }
    const next = this.filterBar.statusValue() === action.status ? "active" : action.status;
    this.filterBar.setStatus(next);
    this.scheduleFilterRefresh("push", 0);
  }

  private kpiOptions(): Parameters<typeof renderKpiCards>[2] {
    return {
      activeStatus: this.filterBar.statusValue(),
      quickSlots: this.getQuickSlots(),
      onAction: (action): void => {
        this.handleKpiAction(action);
      },
    };
  }

  private rerenderActivity(animateSwap = false): void {
    this.activityView.render(
      {
        feed: this.currentFeed(),
        statusFilter: this.filterBar.statusValue(),
        hasActiveQuery: this.filterBar.query().size > 0,
        onSetGroupMode: (next: GroupingMode) => {
          if (this.disclosure.groupMode === next) return;
          this.disclosure.groupMode = next;
          this.syncRoute("push");
          this.rerenderActivity(true);
        },
      },
      animateSwap,
    );
  }

  private renderFeed(data: JobsFeed): void {
    const selection = this.filterBar.query();
    this.feedState = { kind: "ready", data };
    this.renderedVersion = this.filterVersion;
    this.activity.classList.remove(styles.opsActivityLoading);
    if (data.observed_at !== null) {
      pruneDisclosureState(this.disclosure, collectActiveDisclosureKeys(data));
    }
    if (this.jobsTab !== null) {
      this.jobsTab.textContent = formatJobsTabLabel(data);
      const activeCount = data.summary.running + data.summary.queued;
      this.jobsTab.title = `${String(activeCount)} active jobs (${String(data.summary.running)} running, ${String(data.summary.queued)} queued)`;
    }
    this.filterBar.syncFromFeed(data, selection);
    renderKpiCards(this.cards, data, this.kpiOptions());
    const animateSwap = this.animateNextSwap;
    this.animateNextSwap = false;
    this.rerenderActivity(animateSwap);
  }

  private async refresh(signal: AbortSignal): Promise<void> {
    const version = this.filterVersion;
    if (this.feedState.kind === "idle") this.feedState = { kind: "loading" };
    try {
      const { data, served } = await fetchJobsFeed(this.filterBar.query(), signal);
      if (signal.aborted || this.disposed) return;
      if (isStaleJobsFeed(served, this.streamVersion, this.feedVersion)) {
        // The response was captured before the stream announced the current state.
        this.jobsPoller.notify();
        return;
      }
      this.feedVersion = served;
      this.applyFeed(data, version, true);
    } catch {
      if (signal.aborted || this.disposed) return;
      this.activity.classList.remove(styles.opsActivityLoading);
      const existing = this.currentFeed();
      const message =
        existing === null
          ? "Jobs could not be loaded. Retrying…"
          : "Jobs could not be refreshed. Showing the last successful update.";
      this.feedState =
        existing === null
          ? { kind: "error", error: message }
          : { kind: "stale", data: existing, error: message };
      this.statusWrap.hidden = false;
      const errNode = node("p", message);
      errNode.className = styles.opsStatus;
      errNode.setAttribute("role", "status");
      this.statusWrap.replaceChildren(errNode);
    }
  }

  private applyFeed(data: JobsFeed, version: number, animate: boolean): void {
    renderFreshnessPill(this.freshness, data);
    renderStatusNoticesBanner(this.statusWrap, data, {
      onFilterRepo: (repo) => {
        this.filterBar.setRepo(repo);
        this.scheduleFilterRefresh("push", 0);
      },
    });
    this.gate.run(() => {
      this.motion.applyUpdate({
        data,
        version,
        canAnimate:
          animate &&
          this.renderedVersion === version &&
          typeof this.currentFeed()?.observed_at === "number",
        isCurrentVersion: () => !this.disposed && version === this.filterVersion,
        onRender: (feed) => {
          this.renderFeed(feed);
        },
      });
    });
  }

  applySnapshot(payload: unknown, version: StreamVersion): void {
    if (
      payload === null ||
      payload === undefined ||
      this.disposed ||
      this.root.closest("[hidden]") !== null ||
      this.filterBar.query().size !== 0 ||
      (this.feedVersion?.epoch === version.epoch && this.feedVersion.sequence >= version.sequence)
    ) {
      return;
    }
    const feed = validateJsonValue(payload, JobsFeedSchema, "GitOps stream snapshot");
    this.feedVersion = version;
    this.applyFeed(feed, this.filterVersion, false);
  }

  private applyHistoryEvent(event: HistoryChangeEvent): void {
    if (!this.root.isConnected || this.disposed) {
      this.dispose();
      return;
    }
    if (event.route.tab !== "git-ops") return;
    if (event.route.gitOpsView !== this.activeView) {
      this.activeView = event.route.gitOpsView;
      this.freshness.hidden = this.activeView !== "jobs";
      this.subTabs?.selectById(VIEW_TO_TAB[this.activeView] ?? "gitops-jobs", {
        notify: false,
        direction: event.direction,
      });
    }
    const nextGroup: GroupingMode = event.route.params.get("group") === "org" ? "org" : "host";
    const groupChanged = this.disclosure.groupMode !== nextGroup;
    this.disclosure.groupMode = nextGroup;

    const beforeQuery = this.filterBar.query().toString();
    this.filterBar.readFromParams(event.route.params, this.currentFeed());
    syncKpiCardPressed(this.cards, this.filterBar.statusValue());
    if (this.filterBar.query().toString() !== beforeQuery) {
      this.animateNextSwap = true;
      this.filterVersion += 1;
      this.jobsPoller.triggerNow({ abortInFlight: true, ignorePause: true });
    } else if (groupChanged) {
      this.rerenderActivity(true);
    }
  }

  private bindGlobalListeners(jobsPanel: HTMLElement): void {
    this.cleanups.push(
      this.history.subscribe((event) => {
        this.applyHistoryEvent(event);
      }),
    );
    this.cleanups.push(
      attachSearchShortcut(this.root, jobsPanel, () => {
        this.filterBar.focusSearch();
      }),
    );
    const onVisibilityCancelMotion = (): void => {
      if (!this.root.isConnected || this.disposed) {
        this.dispose();
        return;
      }
      if (document.visibilityState !== "visible") {
        this.clearDebounce();
        this.motion.cancel();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityCancelMotion);
    this.cleanups.push(() => {
      document.removeEventListener("visibilitychange", onVisibilityCancelMotion);
    });
  }

  refreshSlots(): void {
    const feed = this.currentFeed();
    if (this.disposed || feed === null) return;
    renderKpiCards(this.cards, feed, this.kpiOptions());
  }

  notify(streamVersion?: string | null): void {
    if (streamVersion !== undefined) this.streamVersion = parseStreamVersion(streamVersion);
    if (this.disposed || !this.root.isConnected || document.visibilityState !== "visible") return;
    if (this.root.closest("[hidden]") !== null || this.isPaused()) return;
    this.jobsPoller.notify();
    this.fleet.notify();
    this.historyPanel.notify();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearDebounce();
    this.motion.cancel();
    for (const cleanup of this.cleanups) cleanup();
    this.cleanups.length = 0;
    if (this.ownsHistory) this.history.dispose();
    this.jobsPoller.dispose();
    this.activityView.dispose();
    this.historyPanel.dispose();
    disposeIfSupported(this.fleet);
    disposeIfSupported(this.gate);
    this.gate.run(() => undefined);
  }
}

export function mountGitOps(root: HTMLElement, mountOptions?: GitOpsOptions): GitOpsHandle {
  return new GitOpsController(root, mountOptions);
}
