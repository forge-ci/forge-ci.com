import { duration } from "../format";
import { node } from "../git-ops-dom";
import { buildSlotsSummaryView } from "../git-ops-view";
import type { JobsFeed } from "./schemas";

const fmt = (seconds: number | null): string => (seconds === null ? "—" : duration(seconds));

interface KpiCardSpec {
  readonly label: string;
  readonly value: string | number;
  readonly caption: string;
  readonly filterStatus: string;
}

function buildKpiSpecs(data: JobsFeed): readonly KpiCardSpec[] {
  const scoped = data.filtered_summary ?? data.summary;
  const isScoped = data.filtered_summary !== null;
  const slotsView = buildSlotsSummaryView(data.hosts);
  const runningParts = [`${String(scoped.dell)} Dell`, `${String(scoped.hosted)} hosted`];
  if (scoped.other > 0) runningParts.push(`${String(scoped.other)} other`);
  if (scoped.stale_running > 0) runningParts.push(`${String(scoped.stale_running)} stale`);
  if (isScoped) runningParts.push(`of ${String(data.summary.running)} total`);

  const queuedParts = [`Oldest ${fmt(scoped.oldest_wait_s)}`];
  if (scoped.stale_queued > 0) queuedParts.push(`${String(scoped.stale_queued)} stale`);
  if (isScoped) queuedParts.push(`of ${String(data.summary.queued)} total`);

  return [
    {
      label: "Running",
      value: scoped.running,
      caption: runningParts.join(" · "),
      filterStatus: "running",
    },
    {
      label: "Queued",
      value: scoped.queued,
      caption: queuedParts.join(" · "),
      filterStatus: "queued",
    },
    { label: "Slots busy", value: slotsView.display, caption: slotsView.caption, filterStatus: "" },
    {
      label: "Queue wait",
      value: `${fmt(scoped.wait_p50_s)} / ${fmt(scoped.wait_p95_s)}`,
      caption: "p50 / p95 · 1h",
      filterStatus: "",
    },
    {
      label: "Runtime",
      value: `${fmt(scoped.runtime_p50_s)} / ${fmt(scoped.runtime_p95_s)}`,
      caption: "p50 / p95 · 1h",
      filterStatus: "",
    },
    {
      label: "Over typical",
      value: scoped.over_typical,
      caption: "Runtime >p95 or >2× p50",
      filterStatus: "over_typical",
    },
    {
      label: "Failed · 1h",
      value: scoped.failed,
      caption: `Of ${String(scoped.finished)} sampled completions`,
      filterStatus: "failed",
    },
  ];
}

export function renderKpiCards(
  container: HTMLElement,
  data: JobsFeed,
  activeStatus: string,
  onSelectStatus: (status: string) => void,
): void {
  const entries = buildKpiSpecs(data);
  container.replaceChildren(
    ...entries.map(({ label, value, caption, filterStatus }) => {
      const card = node(filterStatus === "" ? "div" : "button");
      if (card instanceof HTMLButtonElement) {
        card.type = "button";
        card.setAttribute("aria-pressed", String(activeStatus === filterStatus));
        card.addEventListener("click", () => {
          onSelectStatus(activeStatus === filterStatus ? "active" : filterStatus);
        });
      }
      card.className = "host-card ops-stat";
      const display = data.observed_at === null && label !== "Slots busy" ? "—" : String(value);
      card.append(node("span", label), node("strong", display), node("small", caption));
      return card;
    }),
  );
}
