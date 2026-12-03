import { duration } from "../format";
import { node, qs } from "../git-ops-dom";
import { buildSlotsSummaryView } from "../git-ops-view";
import styles from "../git-ops.module.css";
import type { JobsFeed } from "./schemas";

const fmt = (seconds: number | null): string => (seconds === null ? "—" : duration(seconds));
const EXTREME_WAIT_S = 24 * 60 * 60;

export type KpiCardAction =
  | { readonly kind: "toggle_status"; readonly status: string }
  | { readonly kind: "focus_queue" }
  | { readonly kind: "open_fleet" };

type KpiTone = "default" | "warn" | "danger";

interface KpiCardSpec {
  readonly id: string;
  readonly label: string;
  readonly value: string | number;
  readonly caption: string;
  readonly tooltip: string;
  readonly cue: string;
  readonly tone: KpiTone;
  readonly activeWhenStatus: string | null;
  readonly action: KpiCardAction;
}

function formatFailureCaption(failed: number, finished: number): string {
  if (finished <= 0) return "0 done · 1h";
  const pct = (failed / finished) * 100;
  const pctText = pct > 0 && pct < 0.1 ? "<0.1%" : `${pct.toFixed(pct >= 10 ? 0 : 1)}%`;
  return `${pctText} of ${String(finished)} · 1h`;
}

function buildLiveKpiSpecs(data: JobsFeed): readonly KpiCardSpec[] {
  const scoped = data.filtered_summary ?? data.summary;
  const isScoped = data.filtered_summary !== null;
  const slotsView = buildSlotsSummaryView(data.hosts);

  const runningParts = [`${String(scoped.dell)} Dell`, `${String(scoped.hosted)} GitHub-hosted`];
  if (scoped.other > 0) runningParts.push(`${String(scoped.other)} other`);
  if (scoped.stale_running > 0) runningParts.push(`${String(scoped.stale_running)} stale`);
  if (isScoped) runningParts.push(`of ${String(data.summary.running)} total`);

  const extremeWait = scoped.oldest_wait_s !== null && scoped.oldest_wait_s >= EXTREME_WAIT_S;
  const queuedParts = [`Oldest ${fmt(scoped.oldest_wait_s)}`];
  if (extremeWait) queuedParts.push("stale?");
  else if (scoped.stale_queued > 0) queuedParts.push(`${String(scoped.stale_queued)} stale`);
  if (isScoped) queuedParts.push(`of ${String(data.summary.queued)} total`);

  return [
    {
      id: "running",
      label: "Running",
      value: scoped.running,
      caption: runningParts.join(" · "),
      tooltip:
        "Currently running GitHub Actions jobs (self-hosted Dell vs GitHub-hosted). Click to filter to running jobs.",
      cue: "Filter",
      tone: "default",
      activeWhenStatus: "running",
      action: { kind: "toggle_status", status: "running" },
    },
    {
      id: "queued",
      label: "Queued",
      value: scoped.queued,
      caption: queuedParts.join(" · "),
      tooltip: extremeWait
        ? "Jobs currently waiting in queue. Wait >24h often indicates manual approval or stale repository data. Click to filter to queued jobs."
        : "Jobs currently waiting for a runner. Click to filter to queued jobs.",
      cue: "Filter",
      tone: extremeWait ? "warn" : "default",
      activeWhenStatus: "queued",
      action: { kind: "toggle_status", status: "queued" },
    },
    {
      id: "slots_busy",
      label: "Slots busy",
      value: slotsView.display,
      caption: slotsView.caption,
      tooltip:
        "Self-hosted Dell slots currently busy across all org lanes (host agent telemetry; may differ slightly from GitHub API Running count). Click to open Fleet policy.",
      cue: "Fleet ↗",
      tone: slotsView.stale ? "warn" : "default",
      activeWhenStatus: null,
      action: { kind: "open_fleet" },
    },
  ];
}

function buildMetricsKpiSpecs(data: JobsFeed): readonly KpiCardSpec[] {
  const scoped = data.filtered_summary ?? data.summary;
  return [
    {
      id: "queue_wait",
      label: "Queue wait",
      value: `${fmt(scoped.wait_p50_s)} / ${fmt(scoped.wait_p95_s)}`,
      caption: "p50 / p95 · 1h",
      tooltip:
        "Median (p50) and 95th-percentile queue wait for jobs started in the last 1h. Click to inspect queued jobs.",
      cue: "Inspect",
      tone: "default",
      activeWhenStatus: null,
      action: { kind: "focus_queue" },
    },
    {
      id: "runtime",
      label: "Runtime",
      value: `${fmt(scoped.runtime_p50_s)} / ${fmt(scoped.runtime_p95_s)}`,
      caption: "p50 / p95 · 1h",
      tooltip:
        "Median (p50) and 95th-percentile execution runtime for jobs completed in the last 1h. Click to view recently finished jobs.",
      cue: "Finished",
      tone: "default",
      activeWhenStatus: "finished",
      action: { kind: "toggle_status", status: "finished" },
    },
    {
      id: "over_typical",
      label: "Over typical",
      value: scoped.over_typical,
      caption: ">job p95 or >2× p50",
      tooltip:
        "Currently running jobs exceeding their own historical per-job p95 or 2× p50 baseline. Click to filter.",
      cue: "Filter",
      tone: scoped.over_typical > 0 ? "warn" : "default",
      activeWhenStatus: "over_typical",
      action: { kind: "toggle_status", status: "over_typical" },
    },
    {
      id: "failed",
      label: "Failed",
      value: scoped.failed,
      caption: formatFailureCaption(scoped.failed, scoped.finished),
      tooltip:
        "Jobs that failed or timed out in the last 1h across recorded completions. Click to filter to failed jobs.",
      cue: "Filter",
      tone: scoped.failed > 0 ? "danger" : "default",
      activeWhenStatus: "failed",
      action: { kind: "toggle_status", status: "failed" },
    },
  ];
}

function buildKpiSpecs(data: JobsFeed): readonly KpiCardSpec[] {
  return [...buildLiveKpiSpecs(data), ...buildMetricsKpiSpecs(data)];
}

function applyToneClass(card: HTMLElement, tone: KpiTone): void {
  card.classList.toggle(styles.opsStatWarn, tone === "warn");
  card.classList.toggle(styles.opsStatDanger, tone === "danger");
}

function createKpiCardElement(
  spec: KpiCardSpec,
  onAction: (action: KpiCardAction) => void,
): HTMLButtonElement {
  const card = node("button");
  card.type = "button";
  card.className = `host-card ops-stat ${styles.opsStatCard}`;
  card.dataset["kpiId"] = spec.id;
  if (spec.activeWhenStatus !== null) {
    card.dataset["kpiStatus"] = spec.activeWhenStatus;
  }

  const header = node("div");
  header.className = styles.opsStatHead;
  const label = node("span", spec.label);
  const cue = node("span", spec.cue);
  cue.className = styles.opsStatCue;
  cue.setAttribute("aria-hidden", "true");
  header.append(label, cue);

  const value = node("strong");
  const caption = node("small");
  card.append(header, value, caption);
  card.addEventListener("click", () => {
    onAction(spec.action);
  });
  return card;
}

export function syncKpiCardPressed(container: HTMLElement, activeStatus: string): void {
  for (const child of container.children) {
    if (!(child instanceof HTMLButtonElement)) continue;
    const matchStatus = child.dataset["kpiStatus"];
    if (matchStatus !== undefined) {
      child.setAttribute("aria-pressed", String(activeStatus === matchStatus));
    } else {
      child.removeAttribute("aria-pressed");
    }
  }
}

export function renderKpiCards(
  container: HTMLElement,
  data: JobsFeed,
  activeStatus: string,
  onAction: (action: KpiCardAction) => void,
): void {
  const entries = buildKpiSpecs(data);
  const existing = new Map<string, HTMLButtonElement>();
  for (const child of container.children) {
    if (child instanceof HTMLButtonElement && child.dataset["kpiId"] !== undefined) {
      existing.set(child.dataset["kpiId"], child);
    }
  }

  const ordered: HTMLButtonElement[] = [];
  for (const spec of entries) {
    const card = existing.get(spec.id) ?? createKpiCardElement(spec, onAction);
    card.title = spec.tooltip;
    applyToneClass(card, spec.tone);
    const display =
      data.observed_at === null && spec.id !== "slots_busy" ? "—" : String(spec.value);
    const strong = qs(card, "strong", HTMLElement);
    const small = qs(card, "small", HTMLElement);
    if (strong !== null && strong.textContent !== display) strong.textContent = display;
    if (small !== null && small.textContent !== spec.caption) small.textContent = spec.caption;
    ordered.push(card);
  }

  const sameOrder =
    container.children.length === ordered.length &&
    ordered.every((card, index) => container.children.item(index) === card);
  if (!sameOrder) {
    container.replaceChildren(...ordered);
  }
  syncKpiCardPressed(container, activeStatus);
}
