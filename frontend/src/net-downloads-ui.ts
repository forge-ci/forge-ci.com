import type { HostInfo, Sample } from "./api";
import { FrameCoalescer } from "./async-runtime";
import { bytes, rate } from "./format";
import {
  type AggregatedDownload,
  cacheShareText,
  type DownloadView,
  LIVE_NOW_S,
  LIVE_RECENT_S,
  type NetworkDownloadsSummary,
  primaryMetric,
  sourceLabel,
  summarizeNetworkDownloads,
  type TimestampDownloads,
} from "./net-downloads";

const TOP_HOVER_LIMIT = 3;
const TOP_POPOVER_LIMIT = 10;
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

function barColorVar(item: AggregatedDownload): string {
  return item.hosts[0]?.colorVar ?? "--series-1";
}

function formatPrimaryValue(item: AggregatedDownload, useBytes: boolean): string {
  if (useBytes) {
    return item.rxBytes > 0 ? bytes(item.rxBytes) : bytes(item.cachedBytes);
  }
  return item.rxBps > 0 ? rate(item.rxBps) : rate(item.cachedBps);
}

function renderStackedBar(
  item: AggregatedDownload,
  maxPrimary: number,
  useBytes: boolean,
): HTMLDivElement {
  const track = el("div", "net-dl-bar-track");
  track.setAttribute("aria-hidden", "true");
  const totalValue = primaryMetric(item, useBytes);
  const pctWidth = maxPrimary > 0 ? Math.max(4, Math.min(100, (100 * totalValue) / maxPrimary)) : 0;
  const fill = el("div", "net-dl-bar-fill");
  fill.style.width = `${pctWidth.toFixed(1)}%`;
  const isCacheOnly = useBytes ? item.rxBytes === 0 : item.rxBps === 0;
  if (isCacheOnly) fill.classList.add("net-dl-bar-cached");

  const segments = item.hosts
    .map((h) => ({
      colorVar: h.colorVar,
      weight: isCacheOnly
        ? useBytes
          ? h.cachedBytes
          : h.cachedBps
        : useBytes
          ? h.rxBytes
          : h.rxBps,
    }))
    .filter((seg) => seg.weight > 0);

  if (segments.length === 0) {
    const seg = el("span", "net-dl-bar-seg");
    seg.style.flex = "1 0 0%";
    seg.style.backgroundColor = `var(${barColorVar(item)})`;
    fill.append(seg);
  } else {
    for (const segment of segments) {
      const seg = el("span", "net-dl-bar-seg");
      seg.style.flex = `${String(segment.weight)} 0 0%`;
      seg.style.backgroundColor = `var(${segment.colorVar})`;
      fill.append(seg);
    }
  }
  track.append(fill);
  return track;
}

function renderHoverRow(
  item: AggregatedDownload,
  rank: number,
  maxPrimary: number,
  useBytes: boolean,
  showHostDots: boolean,
): HTMLLIElement {
  const li = el("li", "net-dl-item");
  const row = el("div", "net-dl-row");

  const left = el("div", "net-dl-left");
  left.append(el("span", "net-dl-rank", String(rank)), el("span", "net-dl-name", item.resource));
  if (showHostDots) left.append(hostDots(item));

  const right = el("div", "net-dl-right");
  const cacheLabel = useBytes
    ? cacheShareText(item.rxBytes, item.cachedBytes)
    : cacheShareText(item.rxBps, item.cachedBps);
  if (cacheLabel !== undefined) {
    right.append(el("span", "net-dl-badge", cacheLabel));
  } else if (useBytes && item.peakRxBps > 0) {
    right.append(el("span", "net-dl-meta", `peak ${rate(item.peakRxBps)}`));
  }
  right.append(el("strong", "net-dl-value", formatPrimaryValue(item, useBytes)));

  row.append(left, right);
  li.append(row, renderStackedBar(item, maxPrimary, useBytes));
  return li;
}

function renderPopoverRow(
  item: AggregatedDownload,
  rank: number,
  maxPrimary: number,
  useBytes: boolean,
): HTMLLIElement {
  const li = el("li", rank <= TOP_HOVER_LIMIT ? "net-dl-item net-dl-item-top" : "net-dl-item");
  const row = el("div", "net-dl-row");

  const left = el("div", "net-dl-left");
  const rankBadge = el(
    "span",
    rank <= TOP_HOVER_LIMIT ? "net-dl-rank net-dl-rank-top" : "net-dl-rank",
    String(rank),
  );
  left.append(rankBadge, el("span", "net-dl-name", item.resource));

  const right = el("div", "net-dl-right");
  const cacheLabel = useBytes
    ? cacheShareText(item.rxBytes, item.cachedBytes)
    : cacheShareText(item.rxBps, item.cachedBps);
  if (cacheLabel !== undefined) {
    right.append(el("span", "net-dl-badge", cacheLabel));
  }
  right.append(el("strong", "net-dl-value", formatPrimaryValue(item, useBytes)));
  row.append(left, right);

  const sub = el("div", "net-dl-sub");
  const src = sourceLabel(item.source);
  if (src !== undefined) {
    sub.append(el("span", "net-dl-source", src));
  }
  for (const h of item.hosts) {
    const chip = el("span", "net-host-chip");
    const dot = el("span", "net-host-dot");
    dot.style.backgroundColor = `var(${h.colorVar})`;
    const amount = useBytes
      ? h.rxBytes > 0
        ? bytes(h.rxBytes)
        : `${bytes(h.cachedBytes)} cache`
      : h.rxBps > 0
        ? rate(h.rxBps)
        : `${rate(h.cachedBps)} cache`;
    chip.append(dot, el("span", undefined, `${h.label} ${amount}`));
    sub.append(chip);
  }
  if (useBytes && item.peakRxBps > 0) {
    sub.append(el("span", "net-dl-sub-stat", `Peak ${rate(item.peakRxBps)}`));
  }
  if (item.requests > 0) {
    const reqWord = item.requests === 1 ? "req" : "reqs";
    sub.append(el("span", "net-dl-sub-stat", `${String(item.requests)} ${reqWord}`));
  }

  li.append(row, renderStackedBar(item, maxPrimary, useBytes), sub);
  return li;
}

function renderHoverContents(
  target: HTMLElement,
  summary: NetworkDownloadsSummary,
  windowLabel: string,
  scopedHost?: { readonly label: string; readonly colorVar: string },
): void {
  const { hoverMode, hoverItems } = summary;
  const head = el("div", "net-hover-head");
  const titleWrap = el("span", "net-hover-title-wrap");
  if (scopedHost !== undefined) {
    const dot = el("span", "net-host-dot");
    dot.style.backgroundColor = `var(${scopedHost.colorVar})`;
    titleWrap.append(dot, el("span", "net-hover-host", scopedHost.label));
  }
  titleWrap.append(
    el("span", "net-hover-title", scopedHost === undefined ? "Top 3 downloads" : "Top 3"),
  );
  head.append(titleWrap);

  const scopeLabel =
    hoverMode === "live"
      ? "Live · now"
      : hoverMode === "recent"
        ? "Live · 30s"
        : hoverMode === "window"
          ? `Quiet now · ${windowLabel}`
          : hoverMode === "idle"
            ? `Last ${windowLabel}`
            : "No telemetry";
  head.append(el("span", "net-hover-scope", scopeLabel));

  if (hoverMode === "unavailable") {
    const msg = el(
      "p",
      "net-hover-empty",
      scopedHost === undefined
        ? "Awaiting network fetch telemetry from hosts."
        : `No network fetch telemetry reported by ${scopedHost.label}.`,
    );
    const hint = el(
      "p",
      "net-hover-hint",
      "Mount /var/log/nginx or /run/forge/net-fetch.json on runner agents.",
    );
    target.replaceChildren(head, msg, hint);
    return;
  }

  if (hoverItems.length === 0) {
    const msg = el(
      "p",
      "net-hover-empty",
      scopedHost === undefined
        ? `No tracked downloads in the last ${windowLabel}.`
        : `No tracked downloads on ${scopedHost.label} in the last ${windowLabel}.`,
    );
    const foot = el("div", "net-hover-foot", "Click to inspect full breakdown");
    target.replaceChildren(head, msg, foot);
    return;
  }

  const useBytes = hoverMode === "window";
  const top = hoverItems.slice(0, TOP_HOVER_LIMIT);
  const maxVal = top.reduce((m, item) => Math.max(m, primaryMetric(item, useBytes)), 0);
  const list = el("ol", "net-dl-list");
  top.forEach((item, index) => {
    list.append(renderHoverRow(item, index + 1, maxVal, useBytes, scopedHost === undefined));
  });

  const extra = hoverItems.length - top.length;
  const footText =
    extra > 0
      ? `+${String(extra)} more · Click for full breakdown`
      : "Click to pin & inspect breakdown";
  const foot = el("div", "net-hover-foot", footText);
  target.replaceChildren(head, list, foot);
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

type PopoverScope = "live" | "window";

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
  private readonly liveTab: HTMLButtonElement;
  private readonly windowTab: HTMLButtonElement;
  private readonly hostFilterRow: HTMLDivElement;
  private readonly popoverBody: HTMLDivElement;
  private readonly card: HTMLElement;
  private readonly summaryCache: NetworkDownloadsSummaryCache;
  private readonly positionFrame = new FrameCoalescer();

  private workerHoverCard: HTMLDivElement | undefined;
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
  private popoverScope: PopoverScope = "live";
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
    this.trigger.setAttribute("popovertarget", "net-downloads-popover");
    this.trigger.setAttribute("aria-haspopup", "dialog");
    this.trigger.setAttribute("aria-expanded", "false");
    this.trigger.setAttribute("aria-controls", "net-downloads-popover");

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
    this.popover.id = "net-downloads-popover";
    this.popover.popover = "auto";
    this.popover.setAttribute("role", "dialog");
    this.popover.setAttribute("aria-labelledby", "net-downloads-popover-title");

    const popHeader = el("div", "net-popover-header");
    const popTitle = el("h3", undefined, "Network downloads");
    popTitle.id = "net-downloads-popover-title";

    const closeBtn = el("button", "admin-details-button", "Close");
    closeBtn.type = "button";
    closeBtn.autofocus = true;
    closeBtn.setAttribute("aria-label", "Close network downloads");
    closeBtn.setAttribute("popovertarget", this.popover.id);
    closeBtn.setAttribute("popovertargetaction", "hide");
    popHeader.append(popTitle, closeBtn);

    const popToolbar = el("div", "net-popover-toolbar");
    const scopeGroup = el("div", "segmented net-scope-segmented");
    scopeGroup.setAttribute("role", "group");
    scopeGroup.setAttribute("aria-label", "Download scope");
    this.liveTab = el("button", undefined, "Live");
    this.liveTab.type = "button";
    this.liveTab.setAttribute("aria-pressed", "true");
    this.windowTab = el("button", undefined, `Window (${this.windowLabel})`);
    this.windowTab.type = "button";
    this.windowTab.setAttribute("aria-pressed", "false");
    this.liveTab.addEventListener("click", () => {
      this.userPickedScope = true;
      this.setScope("live");
    });
    this.windowTab.addEventListener("click", () => {
      this.userPickedScope = true;
      this.setScope("window");
    });
    scopeGroup.append(this.liveTab, this.windowTab);

    this.hostFilterRow = el("div", "net-host-filter");
    this.hostFilterRow.setAttribute("role", "group");
    this.hostFilterRow.setAttribute("aria-label", "Filter downloads by host");
    this.hostFilterRow.hidden = true;
    popToolbar.append(scopeGroup, this.hostFilterRow);

    this.popoverBody = el("div", "net-popover-body");
    const popFoot = el(
      "p",
      "net-popover-foot",
      "Observed from host download cache logs and fetch snapshots. Physical NIC throughput also includes unproxied traffic.",
    );
    this.popover.append(popHeader, popToolbar, this.popoverBody, popFoot);
    card.append(this.hoverCard, this.popover);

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
          this.syncScopeButtons();
        }
        this.renderHostFilters();
        this.renderPopoverBody();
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
      hover.remove();
      this.workerHoverCard = undefined;
      this.workerContainer = undefined;
    };
  }

  openPopoverFor(hostId: string | undefined): void {
    this.popoverHostId = hostId;
    this.hideHoverCard();
    this.hideWorkerHoverCard();
    if (this.isPopoverOpen()) {
      this.renderHostFilters();
      this.renderPopoverBody();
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
    renderHoverContents(
      this.hoverCard,
      this.summaryFor(hostId),
      this.windowLabel,
      this.hostDescriptor(hostId),
    );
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
    renderHoverContents(
      this.workerHoverCard,
      this.summaryFor(hostId),
      this.windowLabel,
      this.hostDescriptor(hostId),
    );
    this.workerHoverCard.hidden = false;
    this.positionFloatingCard(this.workerHoverCard, this.workerContainer, anchor);
  }

  hideWorkerHoverCard(): void {
    this.clearWorkerTimers();
    this.positionFrame.cancel();
    if (this.workerHoverCard !== undefined) this.workerHoverCard.hidden = true;
  }

  private setScope(scope: PopoverScope): void {
    this.popoverScope = scope;
    this.syncScopeButtons();
    this.renderPopoverBody();
  }

  private syncScopeButtons(): void {
    this.liveTab.setAttribute("aria-pressed", String(this.popoverScope === "live"));
    this.windowTab.setAttribute("aria-pressed", String(this.popoverScope === "window"));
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
    this.windowTab.textContent = `Window (${windowLabel})`;
    this.fleetSummary = this.summaryCache.get(hosts, samples, now, windowSeconds);
    this.updateTrigger();
    if (this.isHoverVisible()) {
      renderHoverContents(
        this.hoverCard,
        this.summaryFor(this.hoverHostId),
        this.windowLabel,
        this.hostDescriptor(this.hoverHostId),
      );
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
      renderHoverContents(
        this.workerHoverCard,
        this.summaryFor(this.workerScopeHostId),
        this.windowLabel,
        this.hostDescriptor(this.workerScopeHostId),
      );
      if (this.workerAnchor !== undefined && this.workerContainer !== undefined) {
        this.positionFloatingCard(this.workerHoverCard, this.workerContainer, this.workerAnchor);
      }
    }
    if (this.isPopoverOpen()) {
      this.renderHostFilters();
      this.renderPopoverBody();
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

  private renderHostFilters(): void {
    const reporting = this.hosts.filter((h) => this.summaryFor(h.id).hasTelemetry);
    if (reporting.length < 2 && this.popoverHostId === undefined) {
      this.hostFilterRow.hidden = true;
      return;
    }
    this.hostFilterRow.hidden = false;
    const buttons: HTMLButtonElement[] = [];
    const makeChip = (
      id: string | undefined,
      label: string,
      colorVar?: string,
    ): HTMLButtonElement => {
      const btn = el("button", "net-host-filter-btn");
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(this.popoverHostId === id));
      if (colorVar !== undefined) {
        const dot = el("span", "net-host-dot");
        dot.style.backgroundColor = `var(${colorVar})`;
        btn.append(dot);
      }
      btn.append(el("span", undefined, label));
      btn.addEventListener("click", () => {
        this.popoverHostId = id;
        this.renderHostFilters();
        this.renderPopoverBody();
      });
      return btn;
    };
    buttons.push(makeChip(undefined, "All hosts"));
    for (const host of reporting) {
      const desc = this.hostDescriptor(host.id);
      buttons.push(makeChip(host.id, host.label, desc?.colorVar));
    }
    this.hostFilterRow.replaceChildren(...buttons);
  }

  private renderPopoverBody(): void {
    const scopedSummary = this.summaryFor(this.popoverHostId);
    const useBytes = this.popoverScope === "window";
    const view: DownloadView = useBytes ? scopedSummary.window : scopedSummary.live;

    if (!scopedSummary.hasTelemetry) {
      const hostDesc = this.hostDescriptor(this.popoverHostId);
      this.popoverBody.replaceChildren(
        el(
          "p",
          "net-hover-empty",
          hostDesc === undefined
            ? "Awaiting network fetch telemetry from hosts."
            : `No network fetch telemetry reported by ${hostDesc.label}.`,
        ),
        el(
          "p",
          "net-hover-hint",
          "Runner agents report per-resource download rates automatically when /var/log/nginx or /run/forge/net-fetch.json is mounted.",
        ),
      );
      return;
    }

    const stats = el("div", "net-popover-stats");
    const wanVal = useBytes ? bytes(view.totalRxBytes) : rate(view.totalRxBps);
    const cacheVal = useBytes ? bytes(view.totalCachedBytes) : rate(view.totalCachedBps);
    const hitShare = useBytes
      ? cacheShareText(view.totalRxBytes, view.totalCachedBytes)
      : cacheShareText(view.totalRxBps, view.totalCachedBps);

    const makeStat = (label: string, value: string, detail?: string): HTMLElement => {
      const box = el("div", "net-popover-stat");
      box.append(el("div", "tile-label", label), el("div", "net-popover-stat-value", value));
      if (detail !== undefined) box.append(el("div", "tile-detail", detail));
      return box;
    };

    stats.append(
      makeStat("WAN fetch", wanVal, useBytes ? `Last ${this.windowLabel}` : "Origin"),
      makeStat("Local cache", cacheVal, hitShare ?? "No cache hits"),
      makeStat("Resources", String(view.items.length), useBytes ? "Observed" : "Active"),
    );

    if (view.items.length === 0) {
      const empty = el(
        "p",
        "net-hover-empty",
        useBytes
          ? `No tracked downloads in the last ${this.windowLabel}.`
          : "No active downloads in the last 30s. Switch to Window to inspect earlier spikes.",
      );
      this.popoverBody.replaceChildren(stats, empty);
      return;
    }

    const shown = view.items.slice(0, TOP_POPOVER_LIMIT);
    const maxVal = shown.reduce((m, item) => Math.max(m, primaryMetric(item, useBytes)), 0);
    const list = el("ol", "net-dl-list net-dl-list-full");
    shown.forEach((item, index) => {
      list.append(renderPopoverRow(item, index + 1, maxVal, useBytes));
    });
    this.popoverBody.replaceChildren(stats, list);
  }

  destroy(): void {
    this.clearTimers();
    this.clearWorkerTimers();
    this.positionFrame.dispose();
    this.workerCleanup?.();
    document.removeEventListener("keydown", this.onKeyDown);
  }
}
