import type { HostInfo } from "./api";
import { sampleTs, type SampleList } from "./telemetry-store";
import { type Island, mountIsland } from "./app/island";
import type { NetHead, NetHeadHandlers } from "./app/shell/chart-head";
import {
  Dialog,
  DIALOG_ID,
  DIALOG_TITLE_ID,
  type DialogProps,
  type DialogScope,
} from "./app/net-downloads/dialog";
import { HoverCard, type HoverCardProps } from "./app/net-downloads/hover-card";
import { FrameCoalescer } from "./async-runtime";
import { rate } from "./format";
import { seriesColorVar } from "./series-color";
import {
  type AggregatedDownload,
  type DownloadView,
  LIVE_NOW_S,
  LIVE_RECENT_S,
  type NetworkDownloadsSummary,
  summarizeNetworkDownloads,
  type TimestampDownloads,
} from "./net-downloads";
import {
  HOST_DOT,
  TOOLTIP_ROW,
  TOOLTIP_ROW_LEFT,
  TOOLTIP_ROW_NAME,
  TOOLTIP_SECTION,
  TOOLTIP_SECTION_HEAD,
} from "./chart-tooltip";

const TOP_HOVER_LIMIT = 3;
const HOVER_OPEN_DELAY_MS = 150;
const HOVER_CLOSE_DELAY_MS = 120;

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

// A card that follows the pointer. In dark mode it is lifted off the page by a lighter fill.
const HOVER_CARD =
  "absolute w-[min(350px,calc(100%-24px))] rounded-[10px] border border-line bg-surface px-3 py-2.5 text-[12px] pointer-events-none [box-shadow:var(--shadow-hover-card)] dark:border-line-popover dark:bg-surface-elevated";
// The pinned dialog. It is a flex column only while open, as a closed popover must stay hidden.
const POPOVER =
  "m-auto box-border max-h-[min(86dvh,40rem)] w-[min(33rem,calc(100vw-2rem))] overflow-hidden rounded-[10px] border border-line bg-surface p-4 text-ink [box-shadow:var(--shadow-popover)] open:flex open:flex-col backdrop:bg-[var(--scrim-backdrop)] dark:border-line-popover dark:bg-surface-popover";

function hostDots(item: AggregatedDownload): HTMLElement {
  const wrap = el("span", "inline-flex flex-none items-center gap-[3px]");
  wrap.setAttribute("aria-hidden", "true");
  for (const h of item.hosts) {
    const dot = el("span", HOST_DOT);
    dot.style.backgroundColor = `var(${h.colorVar})`;
    wrap.append(dot);
  }
  return wrap;
}

/** Build the compact Top-3 downloads section appended to the Network throughput chart tooltip. */
export function buildTooltipDownloadsSection(data: TimestampDownloads): HTMLElement | null {
  if (!data.hasTelemetry) return null;
  const section = el("div", TOOLTIP_SECTION);
  section.dataset["tip"] = "net-section";
  section.append(el("div", TOOLTIP_SECTION_HEAD, "Top downloads"));
  if (data.items.length === 0) {
    section.append(el("div", "text-[10.5px] text-ink-secondary", "No active downloads"));
    return section;
  }
  const top = data.items.slice(0, TOP_HOVER_LIMIT);
  for (const item of top) {
    const row = el("div", TOOLTIP_ROW);
    row.dataset["tip"] = "net-row";
    const left = el("div", TOOLTIP_ROW_LEFT);
    left.append(el("span", TOOLTIP_ROW_NAME, item.resource), hostDots(item));
    const val = el(
      "strong",
      "flex-none text-right whitespace-nowrap text-ink tabular-nums",
      item.rxBps > 0 ? rate(item.rxBps) : `${rate(item.cachedBps)} cache`,
    );
    row.append(left, val);
    section.append(row);
  }
  const remaining = data.items.length - top.length;
  if (remaining > 0) {
    const more = el("div", "text-[10.5px] text-ink-secondary", `+${String(remaining)} more`);
    more.dataset["tip"] = "net-more";
    section.append(more);
  }
  return section;
}

const EMPTY_VIEW: DownloadView = {
  hasTelemetry: false,
  totalRxBps: 0,
  totalCachedBps: 0,
  totalRxBytes: 0,
  totalCachedBytes: 0,
  items: [],
};

const EMPTY_SUMMARY: NetworkDownloadsSummary = {
  hasTelemetry: false,
  live: EMPTY_VIEW,
  window: EMPTY_VIEW,
  hoverMode: "unavailable",
  hoverItems: [],
};

interface SummaryCacheEntry {
  readonly windowSeconds: number;
  readonly latestSampleKey: string;
  readonly liveBucket: number;
  readonly computedAtNow: number;
  readonly summary: NetworkDownloadsSummary;
}

/**
 * Memoizes `summarizeNetworkDownloads()` per `(hostId, windowSeconds, latestSampleTs)`
 * so runner cards, host filter pills, and 2s chart ticks share computed summaries
 * instead of rescanning 2-hour sample arrays redundantly.
 */
function lastTs(list: SampleList | undefined): number {
  const ts = list === undefined ? Number.NaN : sampleTs(list, list.length - 1);
  return Number.isNaN(ts) ? 0 : ts;
}

export class NetworkDownloadsSummaryCache {
  private readonly entries = new Map<string, SummaryCacheEntry>();

  get(
    hosts: readonly HostInfo[],
    samples: ReadonlyMap<string, SampleList>,
    now: number,
    windowSeconds: number,
    hostId?: string,
  ): NetworkDownloadsSummary {
    const cacheKey = hostId ?? "*";
    let latestSampleKey: string;
    let latestTs = 0;
    if (hostId !== undefined) {
      const list = samples.get(hostId);
      latestTs = lastTs(list);
      latestSampleKey = `${String(latestTs)}:${String(list?.length ?? 0)}`;
    } else {
      const parts: string[] = [];
      for (const host of hosts) {
        const list = samples.get(host.id);
        const ts = lastTs(list);
        if (ts > latestTs) latestTs = ts;
        parts.push(`${host.id}:${String(ts)}:${String(list?.length ?? 0)}`);
      }
      latestSampleKey = parts.join("|");
    }
    const liveBucket =
      latestTs === 0 ? 0 : now - latestTs > LIVE_RECENT_S ? 2 : now - latestTs > LIVE_NOW_S ? 1 : 0;
    const existing = this.entries.get(cacheKey);
    if (
      existing?.windowSeconds === windowSeconds &&
      existing.latestSampleKey === latestSampleKey &&
      existing.liveBucket === liveBucket &&
      Math.abs(now - existing.computedAtNow) < 15
    ) {
      return existing.summary;
    }
    const summary = summarizeNetworkDownloads(hosts, samples, now, windowSeconds, hostId);
    this.entries.set(cacheKey, {
      windowSeconds,
      latestSampleKey,
      liveBucket,
      computedAtNow: now,
      summary,
    });
    return summary;
  }

  clear(): void {
    this.entries.clear();
  }
}

export class NetworkDownloadsDisclosure {
  private readonly hoverCard: HTMLDivElement;
  private readonly popover: HTMLDivElement;
  private readonly hoverView: Island<HoverCardProps>;
  private readonly dialogView: Island<DialogProps>;
  private readonly card: HTMLElement;
  private readonly onHeadChange: () => void;
  private readonly summaryCache: NetworkDownloadsSummaryCache;
  private readonly positionFrame = new FrameCoalescer();

  private workerHoverCard: HTMLDivElement | undefined;
  private workerHoverView: Island<HoverCardProps> | undefined;
  private workerContainer: HTMLElement | undefined;
  private workerScopeHostId: string | undefined;
  private workerAnchor: HTMLElement | undefined;
  private workerOpenTimer: number | undefined;
  private workerCloseTimer: number | undefined;
  private workerCleanup: (() => void) | undefined;

  private openTimer: number | undefined;
  private closeTimer: number | undefined;
  private hoverHostId: string | undefined;
  private hoverAnchor: HTMLElement | undefined;
  private head: Omit<NetHead, "handlers"> = { label: "Top 3", active: false, expanded: false };
  private popoverScope: DialogScope = "live";
  private popoverHostId: string | undefined;
  private userPickedScope = false;

  private hosts: readonly HostInfo[] = [];
  private samples: ReadonlyMap<string, SampleList> = new Map();
  private now = 0;
  private windowSeconds = 900;
  private windowLabel = "15 min";
  private fleetSummary: NetworkDownloadsSummary = EMPTY_SUMMARY;

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      if (this.isHoverVisible()) this.hideHoverCard();
      if (this.isWorkerHoverVisible()) this.hideWorkerHoverCard();
    }
  };

  constructor(
    card: HTMLElement,
    summaryCache: NetworkDownloadsSummaryCache,
    /** Called when `headState()` changes. */
    onHeadChange: () => void,
  ) {
    this.onHeadChange = onHeadChange;
    this.card = card;
    this.summaryCache = summaryCache;
    // The chart head of this card is denser than the others: it also holds the downloads trigger.
    card.classList.add(
      "relative",
      "[&_[data-ui=chart-head]]:gap-x-2.5",
      "[&_[data-ui=chart-head]]:gap-y-2",
      "[&_[data-ui=legend]]:gap-2.5",
    );

    this.hoverCard = el("div", `${HOVER_CARD} z-20`);
    this.hoverCard.dataset["net"] = "hover-card";
    this.hoverCard.setAttribute("role", "status");
    this.hoverCard.hidden = true;

    this.popover = el("div", POPOVER);
    this.popover.id = DIALOG_ID;
    this.popover.popover = "auto";
    this.popover.setAttribute("role", "dialog");
    this.popover.setAttribute("aria-labelledby", DIALOG_TITLE_ID);
    card.append(this.hoverCard, this.popover);
    this.hoverView = mountIsland(this.hoverCard, HoverCard);
    this.dialogView = mountIsland(this.popover, Dialog);
    this.renderDialog();

    this.popover.addEventListener("toggle", () => {
      const open = this.isPopoverOpen();
      this.setHead({ ...this.head, expanded: open });
      if (open) {
        this.hideHoverCard();
        this.hideWorkerHoverCard();
        if (!this.userPickedScope) {
          const activeSummary = this.summaryFor(this.popoverHostId);
          this.popoverScope =
            activeSummary.live.items.length === 0 && activeSummary.window.items.length > 0
              ? "window"
              : "live";
        }
        this.renderDialog();
      }
    });
    document.addEventListener("keydown", this.onKeyDown);
  }

  /** What the chart head shows on the "Top 3" trigger. */
  headState(): NetHead {
    return { ...this.head, handlers: this.headHandlers };
  }

  private setHead(next: Omit<NetHead, "handlers">): void {
    const prev = this.head;
    if (
      prev.label === next.label &&
      prev.active === next.active &&
      prev.expanded === next.expanded
    ) {
      return;
    }
    this.head = next;
    this.onHeadChange();
  }

  /** Hovering the heading previews the fleet's Top 3; hovering a legend host previews that host's. */
  private readonly headHandlers: NetHeadHandlers = {
    onGroupEnter: (anchor, pointerType): void => {
      if (pointerType !== "touch") this.scheduleHoverOpen(undefined, anchor);
    },
    onGroupLeave: (): void => {
      this.scheduleHoverClose();
    },
    onTriggerClick: (): void => {
      this.popoverHostId = undefined;
    },
    onTriggerFocus: (trigger): void => {
      if (trigger.matches(":focus-visible") && !this.isPopoverOpen()) {
        this.showHoverCard(undefined, trigger.parentElement ?? trigger);
      }
    },
    onTriggerBlur: (): void => {
      this.hideHoverCard();
    },
    onLegendEnter: (hostId, anchor, pointerType): void => {
      if (pointerType !== "touch") this.scheduleHoverOpen(hostId, anchor);
    },
    onLegendLeave: (): void => {
      this.scheduleHoverClose();
    },
  };

  /** Delegate per-worker mouse-over and click handling on the Utilization runner summary card. */
  attachWorkerHover(utilizationPanel: HTMLElement, runnerSummary: HTMLElement): void {
    this.workerCleanup?.();
    utilizationPanel.classList.add("relative");
    const hover = el("div", `${HOVER_CARD} z-30`);
    hover.dataset["net"] = "worker-hover-card";
    hover.setAttribute("role", "status");
    hover.hidden = true;
    utilizationPanel.append(hover);
    this.workerHoverCard = hover;
    const hoverView = mountIsland(hover, HoverCard);
    this.workerHoverView = hoverView;
    this.workerContainer = utilizationPanel;

    const findWorkerHead = (target: EventTarget | null): HTMLElement | null => {
      if (!(target instanceof Element)) return null;
      return target.closest<HTMLElement>("[data-worker-downloads]");
    };

    const onPointerOver = (event: PointerEvent): void => {
      if (event.pointerType === "touch") return;
      const head = findWorkerHead(event.target);
      if (head === null) return;
      if (event.relatedTarget instanceof Node && head.contains(event.relatedTarget)) return;
      const hostId = head.dataset["workerDownloads"];
      if (hostId !== undefined && hostId.length > 0) {
        this.scheduleWorkerHoverOpen(hostId, head);
      }
    };

    const onPointerOut = (event: PointerEvent): void => {
      const head = findWorkerHead(event.target);
      if (head === null) return;
      if (event.relatedTarget instanceof Node && head.contains(event.relatedTarget)) return;
      this.scheduleWorkerHoverClose();
    };

    const onFocusIn = (event: FocusEvent): void => {
      if (!(event.target instanceof HTMLElement)) return;
      const trigger = event.target.closest<HTMLElement>("[data-worker-downloads-trigger]");
      if (trigger === null || !trigger.matches(":focus-visible") || this.isPopoverOpen()) return;
      const hostId = trigger.dataset["workerDownloadsTrigger"];
      const head = trigger.closest<HTMLElement>("[data-worker-downloads]") ?? trigger;
      if (hostId !== undefined && hostId.length > 0) {
        this.showWorkerHoverCard(hostId, head);
      }
    };

    const onFocusOut = (event: FocusEvent): void => {
      if (!(event.target instanceof Element)) return;
      if (event.target.closest("[data-worker-downloads-trigger]") !== null) {
        this.hideWorkerHoverCard();
      }
    };

    const onClick = (event: MouseEvent): void => {
      if (!(event.target instanceof Element)) return;
      const button = event.target.closest<HTMLElement>("[data-worker-downloads-trigger]");
      if (button === null) return;
      const hostId = button.dataset["workerDownloadsTrigger"];
      if (hostId !== undefined && hostId.length > 0) {
        this.openPopoverFor(hostId);
      }
    };

    runnerSummary.addEventListener("pointerover", onPointerOver);
    runnerSummary.addEventListener("pointerout", onPointerOut);
    runnerSummary.addEventListener("focusin", onFocusIn);
    runnerSummary.addEventListener("focusout", onFocusOut);
    runnerSummary.addEventListener("click", onClick);

    this.workerCleanup = (): void => {
      runnerSummary.removeEventListener("pointerover", onPointerOver);
      runnerSummary.removeEventListener("pointerout", onPointerOut);
      runnerSummary.removeEventListener("focusin", onFocusIn);
      runnerSummary.removeEventListener("focusout", onFocusOut);
      runnerSummary.removeEventListener("click", onClick);
      hoverView.unmount();
      hover.remove();
      this.workerHoverCard = undefined;
      this.workerHoverView = undefined;
      this.workerContainer = undefined;
    };
  }

  openPopoverFor(hostId: string | undefined): void {
    this.popoverHostId = hostId;
    this.hideHoverCard();
    this.hideWorkerHoverCard();
    if (this.isPopoverOpen()) {
      this.renderDialog();
    } else {
      this.popover.showPopover();
    }
  }

  private hostDescriptor(
    hostId: string | undefined,
  ): { label: string; colorVar: string } | undefined {
    if (hostId === undefined) return undefined;
    const idx = this.hosts.findIndex((h) => h.id === hostId);
    const host = idx >= 0 ? this.hosts[idx] : undefined;
    if (host === undefined) return undefined;
    return { label: host.label, colorVar: seriesColorVar(idx) };
  }

  private summaryFor(hostId: string | undefined): NetworkDownloadsSummary {
    if (hostId === undefined) return this.fleetSummary;
    return this.summaryCache.get(this.hosts, this.samples, this.now, this.windowSeconds, hostId);
  }

  private isPopoverOpen(): boolean {
    try {
      return this.popover.matches(":popover-open");
    } catch {
      return false;
    }
  }

  private isHoverVisible(): boolean {
    return this.hoverCard.hidden === false;
  }

  private isWorkerHoverVisible(): boolean {
    return this.workerHoverCard?.hidden === false;
  }

  private clearTimers(): void {
    if (this.openTimer !== undefined) {
      window.clearTimeout(this.openTimer);
      this.openTimer = undefined;
    }
    if (this.closeTimer !== undefined) {
      window.clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }
  }

  private clearWorkerTimers(): void {
    if (this.workerOpenTimer !== undefined) {
      window.clearTimeout(this.workerOpenTimer);
      this.workerOpenTimer = undefined;
    }
    if (this.workerCloseTimer !== undefined) {
      window.clearTimeout(this.workerCloseTimer);
      this.workerCloseTimer = undefined;
    }
  }

  private scheduleHoverOpen(hostId: string | undefined, anchor: HTMLElement): void {
    if (this.isPopoverOpen()) return;
    if (this.closeTimer !== undefined) {
      window.clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }
    if (this.openTimer !== undefined) {
      window.clearTimeout(this.openTimer);
      this.openTimer = undefined;
    }
    if (this.isHoverVisible()) {
      this.showHoverCard(hostId, anchor);
      return;
    }
    this.openTimer = window.setTimeout(() => {
      this.openTimer = undefined;
      if (!this.isPopoverOpen()) this.showHoverCard(hostId, anchor);
    }, HOVER_OPEN_DELAY_MS);
  }

  private scheduleHoverClose(): void {
    if (this.openTimer !== undefined) {
      window.clearTimeout(this.openTimer);
      this.openTimer = undefined;
    }
    if (this.closeTimer !== undefined) {
      window.clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }
    if (!this.isHoverVisible()) return;
    this.closeTimer = window.setTimeout(() => {
      this.closeTimer = undefined;
      this.hoverCard.hidden = true;
    }, HOVER_CLOSE_DELAY_MS);
  }

  private positionFloatingCard(
    floating: HTMLElement,
    container: HTMLElement,
    anchor: HTMLElement,
    belowEl?: Element | null,
  ): void {
    this.positionFrame.schedule(() => {
      if (floating.hidden !== false) return;
      const cRect = container.getBoundingClientRect();
      const aRect = anchor.getBoundingClientRect();
      const bottomAnchor =
        belowEl !== null && belowEl !== undefined
          ? belowEl.getBoundingClientRect().bottom
          : aRect.bottom;
      const top = Math.max(aRect.bottom, bottomAnchor) - cRect.top + 6;
      const width = floating.offsetWidth;
      let left = aRect.left - cRect.left;
      if (left + width > container.clientWidth - 12) left = container.clientWidth - width - 12;
      if (left < 12) left = 12;
      floating.style.top = `${String(Math.round(top))}px`;
      floating.style.left = `${String(Math.round(left))}px`;
    });
  }

  private showHoverCard(hostId: string | undefined, anchor: HTMLElement): void {
    this.clearTimers();
    this.hideWorkerHoverCard();
    this.hoverHostId = hostId;
    this.hoverAnchor = anchor;
    this.hoverView.render(this.hoverProps(hostId));
    this.hoverCard.hidden = false;
    this.positionFloatingCard(
      this.hoverCard,
      this.card,
      anchor,
      this.card.querySelector("[data-ui=chart-desc]"),
    );
  }

  hideHoverCard(): void {
    this.clearTimers();
    this.positionFrame.cancel();
    this.hoverCard.hidden = true;
  }

  private scheduleWorkerHoverOpen(hostId: string, anchor: HTMLElement): void {
    if (this.isPopoverOpen()) return;
    if (this.workerCloseTimer !== undefined) {
      window.clearTimeout(this.workerCloseTimer);
      this.workerCloseTimer = undefined;
    }
    if (this.workerOpenTimer !== undefined) {
      window.clearTimeout(this.workerOpenTimer);
      this.workerOpenTimer = undefined;
    }
    if (this.isWorkerHoverVisible()) {
      this.showWorkerHoverCard(hostId, anchor);
      return;
    }
    this.workerOpenTimer = window.setTimeout(() => {
      this.workerOpenTimer = undefined;
      if (!this.isPopoverOpen()) this.showWorkerHoverCard(hostId, anchor);
    }, HOVER_OPEN_DELAY_MS);
  }

  private scheduleWorkerHoverClose(): void {
    if (this.workerOpenTimer !== undefined) {
      window.clearTimeout(this.workerOpenTimer);
      this.workerOpenTimer = undefined;
    }
    if (this.workerCloseTimer !== undefined) {
      window.clearTimeout(this.workerCloseTimer);
      this.workerCloseTimer = undefined;
    }
    if (!this.isWorkerHoverVisible()) return;
    this.workerCloseTimer = window.setTimeout(() => {
      this.workerCloseTimer = undefined;
      if (this.workerHoverCard !== undefined) this.workerHoverCard.hidden = true;
    }, HOVER_CLOSE_DELAY_MS);
  }

  private showWorkerHoverCard(hostId: string, anchor: HTMLElement): void {
    if (this.workerHoverCard === undefined || this.workerContainer === undefined) return;
    this.clearWorkerTimers();
    this.hideHoverCard();
    this.workerScopeHostId = hostId;
    this.workerAnchor = anchor;
    this.workerHoverView?.render(this.hoverProps(hostId));
    this.workerHoverCard.hidden = false;
    this.positionFloatingCard(this.workerHoverCard, this.workerContainer, anchor);
  }

  hideWorkerHoverCard(): void {
    this.clearWorkerTimers();
    this.positionFrame.cancel();
    if (this.workerHoverCard !== undefined) this.workerHoverCard.hidden = true;
  }

  private hoverProps(hostId: string | undefined): HoverCardProps {
    return {
      summary: this.summaryFor(hostId),
      windowLabel: this.windowLabel,
      scopedHost: this.hostDescriptor(hostId),
    };
  }

  update(
    hosts: readonly HostInfo[],
    samples: ReadonlyMap<string, SampleList>,
    now: number,
    windowSeconds: number,
    windowLabel: string,
  ): void {
    this.hosts = hosts;
    this.samples = samples;
    this.now = now;
    this.windowSeconds = windowSeconds;
    this.windowLabel = windowLabel;
    this.fleetSummary = this.summaryCache.get(hosts, samples, now, windowSeconds);
    this.updateTrigger();
    if (this.isHoverVisible()) {
      this.hoverView.render(this.hoverProps(this.hoverHostId));
      if (this.hoverAnchor !== undefined) {
        this.positionFloatingCard(
          this.hoverCard,
          this.card,
          this.hoverAnchor,
          this.card.querySelector("[data-ui=chart-desc]"),
        );
      }
    }
    if (
      this.isWorkerHoverVisible() &&
      this.workerHoverCard !== undefined &&
      this.workerScopeHostId !== undefined
    ) {
      this.workerHoverView?.render(this.hoverProps(this.workerScopeHostId));
      if (this.workerAnchor !== undefined && this.workerContainer !== undefined) {
        this.positionFloatingCard(this.workerHoverCard, this.workerContainer, this.workerAnchor);
      }
    }
    if (this.isPopoverOpen()) {
      this.renderDialog();
    }
  }

  private updateTrigger(): void {
    const active =
      this.fleetSummary.hoverMode === "live" || this.fleetSummary.hoverMode === "recent";
    const count = this.fleetSummary.hoverItems.length;
    this.setHead({
      ...this.head,
      active,
      label: active && count > 0 ? `Top 3 (${String(count)})` : "Top 3",
    });
  }

  private renderDialog(): void {
    const reporting = this.hosts.filter((host) => this.summaryFor(host.id).hasTelemetry);
    const showFilters = reporting.length >= 2 || this.popoverHostId !== undefined;
    this.dialogView.render({
      summary: this.summaryFor(this.popoverHostId),
      windowLabel: this.windowLabel,
      scope: this.popoverScope,
      onScope: (scope) => {
        this.userPickedScope = true;
        this.popoverScope = scope;
        this.renderDialog();
      },
      hostFilters: showFilters
        ? reporting.map((host) => ({
            id: host.id,
            label: host.label,
            colorVar: this.hostDescriptor(host.id)?.colorVar,
          }))
        : null,
      hostId: this.popoverHostId,
      hostLabel: this.hostDescriptor(this.popoverHostId)?.label,
      onHost: (hostId) => {
        this.popoverHostId = hostId;
        this.renderDialog();
      },
    });
  }

  destroy(): void {
    this.clearTimers();
    this.clearWorkerTimers();
    this.positionFrame.dispose();
    this.workerCleanup?.();
    document.removeEventListener("keydown", this.onKeyDown);
    this.hoverView.unmount();
    this.dialogView.unmount();
  }
}
