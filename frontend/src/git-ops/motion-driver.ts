import { qsa } from "../git-ops-dom";
import {
  collapseCompleted,
  collectExitingRows,
  expandArriving,
  unwrapMotionClips,
} from "../git-ops-job-motion";
import type { JobsFeed } from "./schemas";
import { jobKey } from "./state";

const COMPLETION_HOLD_MS = 900;

export class JobMotionCoordinator {
  private readonly activity: HTMLElement;
  private pendingCollapseTimer: number | undefined;
  private collapsing = false;
  private queuedFeed: { readonly data: JobsFeed; readonly version: number } | null = null;
  private motionController: AbortController | null = null;
  private activeExitingRows: HTMLTableRowElement[] = [];
  private activeArrivingRows: HTMLTableRowElement[] = [];
  private motionEpoch = 0;
  private readonly markCompleted: ((jobKey: string, conclusion: string) => boolean) | undefined;

  constructor(
    activity: HTMLElement,
    markCompleted?: (jobKey: string, conclusion: string) => boolean,
  ) {
    this.activity = activity;
    this.markCompleted = markCompleted;
  }

  cancel(): void {
    this.motionEpoch += 1;
    this.collapsing = false;
    this.queuedFeed = null;
    window.clearTimeout(this.pendingCollapseTimer);
    this.pendingCollapseTimer = undefined;
    this.motionController?.abort();
    this.motionController = null;
    if (this.activeExitingRows.length > 0) {
      unwrapMotionClips(this.activeExitingRows);
      this.activeExitingRows = [];
    }
    if (this.activeArrivingRows.length > 0) {
      unwrapMotionClips(this.activeArrivingRows);
      this.activeArrivingRows = [];
    }
  }

  applyUpdate(options: {
    readonly data: JobsFeed;
    readonly version: number;
    readonly canAnimate: boolean;
    readonly isCurrentVersion: () => boolean;
    readonly onRender: (feed: JobsFeed) => void;
  }): void {
    const { data, version, canAnimate, isCurrentVersion, onRender } = options;
    if (!isCurrentVersion()) return;
    if (this.collapsing) {
      this.queuedFeed = { data, version };
      return;
    }
    this.cancel();
    const animate =
      canAnimate &&
      document.visibilityState === "visible" &&
      this.activity.getClientRects().length > 0;
    const { previous, exiting } = animate
      ? collectExitingRows(
          this.activity,
          new Set(data.jobs.filter((job) => job.state === "running").map(jobKey)),
          new Map(data.completions.map((job) => [jobKey(job), job.conclusion])),
          this.markCompleted,
        )
      : { previous: new Set<string>(), exiting: [] };
    const motion = animate ? new AbortController() : null;
    this.motionController = motion;
    const epoch = this.motionEpoch;
    const isStale = (): boolean =>
      !isCurrentVersion() || epoch !== this.motionEpoch || motion?.signal.aborted === true;

    const renderNext = (): void => {
      this.collapsing = false;
      this.activeExitingRows = [];
      const latest = this.queuedFeed?.version === version ? this.queuedFeed.data : data;
      this.queuedFeed = null;
      if (isStale()) return;
      onRender(latest);
      if (animate && motion !== null && document.visibilityState === "visible") {
        const arriving = qsa(this.activity, "tr[data-running-job]", HTMLTableRowElement).filter(
          (row) => !previous.has(row.dataset["runningJob"] ?? ""),
        );
        this.activeArrivingRows = arriving;
        void expandArriving(arriving, motion.signal).finally(() => {
          if (this.activeArrivingRows === arriving) this.activeArrivingRows = [];
        });
      }
    };
    if (exiting.length === 0) {
      renderNext();
      return;
    }
    this.collapsing = true;
    this.activeExitingRows = exiting;
    this.pendingCollapseTimer = window.setTimeout(() => {
      this.pendingCollapseTimer = undefined;
      if (isStale()) {
        this.collapsing = false;
        this.queuedFeed = null;
        this.activeExitingRows = [];
        return;
      }
      void collapseCompleted(exiting, motion?.signal).then(renderNext);
    }, COMPLETION_HOLD_MS);
  }
}
