import type { HostInfo, Sample } from "./api";
import { type Island, mountIsland } from "./app/island";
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
import {
  type AggregatedDownload,
  type DownloadView,
  LIVE_NOW_S,
  LIVE_RECENT_S,
  type NetworkDownloadsSummary,
  summarizeNetworkDownloads,
  type TimestampDownloads,
} from "./net-downloads";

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

function chevronSvg(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("width", "11");
  svg.setAttribute("height", "11");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("net-trigger-chevron");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "M3 4.5 6 7.5 9 4.5");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.5");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  return svg;
}

function hostDots(item: AggregatedDownload): HTMLElement {
  const wrap = el("span", "net-host-dots");
  wrap.setAttribute("aria-hidden", "true");
  for (const h of item.hosts) {
    const dot = el("span", "net-host-dot");
    dot.style.backgroundColor = `var(${h.colorVar})`;
    wrap.append(dot);
  }
  return wrap;
}

/** Build the compact Top-3 downloads section appended to the Network throughput chart tooltip. */
export function buildTooltipDownloadsSection(data: TimestampDownloads): HTMLElement | null {
  if (!data.hasTelemetry) return null;
  const section = el("div", "tooltip-net-section");
  section.append(el("div", "tooltip-net-head", "Top downloads"));
  if (data.items.length === 0) {
    section.append(el("div", "tooltip-net-empty", "No active downloads"));
    return section;
  }
  const top = data.items.slice(0, TOP_HOVER_LIMIT);
  for (const item of top) {
    const row = el("div", "tooltip-net-row");
    const left = el("div", "tooltip-net-left");
    left.append(el("span", "tooltip-net-name", item.resource), hostDots(item));
    const val = el(
      "strong",
      "tooltip-net-val",
      item.rxBps > 0 ? rate(item.rxBps) : `${rate(item.cachedBps)} cache`,
    );
    row.append(left, val);
    section.append(row);
  }
  const remaining = data.items.length - top.length;
  if (remaining > 0) {
    section.append(el("div", "tooltip-net-more", `+${String(remaining)} more`));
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
export class NetworkDownloadsSummaryCache {
  private readonly entries = new Map<string, SummaryCacheEntry>();

  get(
    hosts: readonly HostInfo[],
    samples: ReadonlyMap<string, readonly Sample[]>,
    now: number,
    windowSeconds: number,
    hostId?: string,
  ): NetworkDownloadsSummary {
    const cacheKey = hostId ?? "*";
    let latestSampleKey: string;
    let latestTs = 0;
    if (hostId !== undefined) {
      const list = samples.get(hostId);
      latestTs = list?.at(-1)?.ts ?? 0;
      latestSampleKey = `${String(latestTs)}:${String(list?.length ?? 0)}`;
    } else {
      const parts: string[] = [];
      for (const host of hosts) {
        const list = samples.get(host.id);
        const ts = list?.at(-1)?.ts ?? 0;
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
  readonly headingGroup: HTMLDivElement;
  private readonly trigger: HTMLButtonElement;
  private readonly triggerDot: HTMLSpanElement;
  private readonly triggerText: HTMLSpanElement;
  private readonly hoverCard: HTMLDivElement;
  private readonly popover: HTMLDivElement;
  private readonly hoverView: Island<HoverCardProps>;
  private readonly dialogView: Island<DialogProps>;
  private readonly card: HTMLElement;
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
  private hoverAnchor: HTMLElement;
  private popoverScope: DialogScope = "live";
  private popoverHostId: string | undefined;
  private userPickedScope = false;

  private hosts: readonly HostInfo[] = [];
  private samples: ReadonlyMap<string, readonly Sample[]> = new Map();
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
    heading: HTMLHeadingElement,
    summaryCache?: NetworkDownloadsSummaryCache,
  ) {
    this.card = card;
    this.summaryCache = summaryCache ?? new NetworkDownloadsSummaryCache();
    card.classList.add("net-chart-card");

    this.headingGroup = el("div", "net-heading-group");
    this.hoverAnchor = this.headingGroup;
    heading.classList.add("net-chart-title");

    this.trigger = el("button", "net-fetch-trigger");
    this.trigger.type = "button";
    this.trigger.setAttribute("popovertarget", DIALOG_ID);
    this.trigger.setAttribute("aria-haspopup", "dialog");
    this.trigger.setAttribute("aria-expanded", "false");
    this.trigger.setAttribute("aria-controls", DIALOG_ID);

    this.triggerDot = el("span", "net-trigger-arrow", "↓");
    this.triggerDot.setAttribute("aria-hidden", "true");
    this.triggerText = el("span", undefined, "Top 3");
    this.trigger.setAttribute("aria-label", "Top 3 network downloads");
    this.trigger.append(this.triggerDot, this.triggerText, chevronSvg());

    this.headingGroup.append(heading, this.trigger);

    this.hoverCard = el("div", "net-hover-card");
    this.hoverCard.setAttribute("role", "status");
    this.hoverCard.hidden = true;

    this.popover = el("div", "net-popover");
    this.popover.id = DIALOG_ID;
    this.popover.popover = "auto";
    this.popover.setAttribute("role", "dialog");
    this.popover.setAttribute("aria-labelledby", DIALOG_TITLE_ID);
    card.append(this.hoverCard, this.popover);
    this.hoverView = mountIsland(this.hoverCard, HoverCard);
    this.dialogView = mountIsland(this.popover, Dialog);
    this.renderDialog();

    this.headingGroup.addEventListener("pointerenter", (event) => {
      if (event.pointerType === "touch") return;
      this.scheduleHoverOpen(undefined, this.headingGroup);
    });
    this.headingGroup.addEventListener("pointerleave", () => {
      this.scheduleHoverClose();
    });
    this.trigger.addEventListener("click", () => {
      this.popoverHostId = undefined;
    });
    this.trigger.addEventListener("focus", () => {
      if (this.trigger.matches(":focus-visible") && !this.isPopoverOpen()) {
        this.showHoverCard(undefined, this.headingGroup);
      }
    });
    this.trigger.addEventListener("blur", () => {
      this.hideHoverCard();
    });
    this.popover.addEventListener("toggle", () => {
      const open = this.isPopoverOpen();
      this.trigger.setAttribute("aria-expanded", String(open));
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

  /** Allow hovering a host in the Network throughput legend to preview that worker's Top 3. */
  bindLegendHost(item: HTMLElement, host: HostInfo): void {
    item.classList.add("net-legend-host");
    item.addEventListener("pointerenter", (event) => {
      if (event.pointerType === "touch") return;
      this.scheduleHoverOpen(host.id, item);
    });
    item.addEventListener("pointerleave", () => {
      this.scheduleHoverClose();
    });
  }

  /** Delegate per-worker mouse-over and click handling on the Utilization runner summary card. */
  attachWorkerHover(utilizationPanel: HTMLElement, runnerSummary: HTMLElement): void {
    this.workerCleanup?.();
    utilizationPanel.classList.add("net-utilization-panel");
    const hover = el("div", "net-hover-card net-worker-hover-card");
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
    return { label: host.label, colorVar: `--series-${String(idx + 1)}` };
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
      this.card.querySelector(".chart-desc"),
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
    samples: ReadonlyMap<string, readonly Sample[]>,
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
      this.positionFloatingCard(
        this.hoverCard,
        this.card,
        this.hoverAnchor,
        this.card.querySelector(".chart-desc"),
      );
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
    this.trigger.classList.toggle("net-trigger-active", active);
    const visible = active && count > 0 ? `Top 3 (${String(count)})` : "Top 3";
    this.triggerText.textContent = visible;
    this.trigger.setAttribute("aria-label", `${visible} network downloads`);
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
