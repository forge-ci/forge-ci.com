// Git Ops "Audit": loads the history feed and renders it through the React view.
import { fetchValidatedJson } from "./api-validate";
import { resolveRunnerEvents, type ResolvedRunnerEvent } from "./app/git-ops/audit-model";
import { AuditView, type AuditViewProps } from "./app/git-ops/audit-view";
import { mountIsland, type Island } from "./app/island";
import { createPoller } from "./git-ops-poller";
import { GitOpsFeedSchema, type GitOpsHistoryFeed } from "./git-ops/schemas";

export {
  buildRepoJobIndex,
  MAX_ALL_EVENTS,
  resolveEventRepository,
} from "./app/git-ops/audit-model";
export type { IndexedJobTiming, RepoJobIndex } from "./app/git-ops/audit-model";

const SEARCH_DEBOUNCE_MS = 150;

export interface GitOpsHistoryOptions {
  readonly isPaused?: () => boolean;
}

export interface GitOpsHistoryHandle {
  notify(): void;
  dispose(): void;
}

class GitOpsHistoryController implements GitOpsHistoryHandle {
  private readonly root: HTMLElement;
  private readonly view: Island<AuditViewProps>;
  private readonly poller: ReturnType<typeof createPoller>;
  private feed: GitOpsHistoryFeed | null = null;
  private nowS = 0;
  private events: readonly ResolvedRunnerEvent[] = [];
  private alert: string | null = null;
  /** What the search box holds. It applies to the next render, which typing delays briefly. */
  private typed = "";
  private showAllEvents = false;
  private searchTimer: number | undefined;
  private disposed = false;

  constructor(root: HTMLElement, options?: GitOpsHistoryOptions) {
    this.root = root;
    root.dataset["opsRegion"] = "audit";
    this.view = mountIsland(root, AuditView);
    this.render();
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    this.poller = createPoller({
      panel: root,
      intervalMs: 30_000,
      isPaused: options?.isPaused ?? ((): boolean => false),
      run: (signal) => this.refresh(signal),
    });
  }

  private render(): void {
    this.view.render({
      feed: this.feed,
      nowS: this.nowS,
      events: this.events,
      term: this.typed,
      showAllEvents: this.showAllEvents,
      alert: this.alert,
      onSearch: (term) => {
        this.search(term);
      },
      onToggleAllEvents: () => {
        this.showAllEvents = !this.showAllEvents;
        this.render();
      },
      onRetry: () => {
        this.poller.triggerNow({ abortInFlight: true, ignorePause: true });
      },
    });
  }

  private search(term: string): void {
    if (this.disposed) return;
    this.typed = term;
    this.clearSearchTimer();
    this.searchTimer = window.setTimeout(() => {
      this.searchTimer = undefined;
      if (!this.disposed && this.feed !== null) this.render();
    }, SEARCH_DEBOUNCE_MS);
  }

  private clearSearchTimer(): void {
    window.clearTimeout(this.searchTimer);
    this.searchTimer = undefined;
  }

  private readonly onVisibilityChange = (): void => {
    if (!this.root.isConnected || this.disposed) {
      this.dispose();
      return;
    }
    if (document.visibilityState !== "visible") this.clearSearchTimer();
  };

  private async refresh(signal: AbortSignal): Promise<void> {
    try {
      const feed = await fetchValidatedJson("/api/git-ops", GitOpsFeedSchema, { signal });
      if (signal.aborted || this.disposed) return;
      this.feed = feed;
      this.nowS = feed.now ?? Date.now() / 1000;
      this.events = resolveRunnerEvents(feed.runner_events, feed.actions?.repositories ?? []);
      this.alert = null;
    } catch {
      if (signal.aborted || this.disposed) return;
      this.alert =
        this.feed !== null
          ? "GitOps history could not be refreshed. Showing the last known snapshot."
          : "GitOps history could not be loaded.";
    }
    this.render();
  }

  notify(): void {
    if (!this.disposed) this.poller.notify();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearSearchTimer();
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.poller.dispose();
    this.view.unmount();
  }
}

export function mountGitOpsHistory(
  root: HTMLElement,
  options?: GitOpsHistoryOptions,
): GitOpsHistoryHandle {
  return new GitOpsHistoryController(root, options);
}
