import { duration } from "../format";
import { renderLaneChip } from "../git-ops-chips";
import { node, qs } from "../git-ops-dom";
import { renderEnhancedJobsTable, renderOrgSummary } from "../git-ops-rows";
import {
  buildEnhancedJobRowView,
  buildHostGroupSummaryView,
  buildOrgGroupViews,
  parseJobLocation,
  type GroupingMode,
  type HostLaneInput,
  type JobViewInput,
} from "../git-ops-view";
import styles from "../git-ops.module.css";
import { renderRuntimeLegend } from "./runtime-bar";
import type { JobsFeed } from "./schemas";
import type { GroupDisclosureState } from "./state";

export interface ActivityRenderContext {
  readonly feed: JobsFeed | null;
  readonly statusFilter: string;
  readonly hasActiveQuery: boolean;
  readonly state: GroupDisclosureState;
  readonly onSetGroupMode: (mode: GroupingMode) => void;
  readonly onRerender: () => void;
}

interface ToolbarConfig {
  readonly title: string;
  readonly groupKeys: readonly string[];
  readonly allOpen: boolean;
  readonly showLegend: boolean;
}

function renderHostSummary(
  host: string,
  runningCount: number,
  hosts: readonly HostLaneInput[],
  filtered: boolean,
): HTMLElement {
  const view = buildHostGroupSummaryView(host, runningCount, hosts);
  const heading = node("summary");
  heading.className = styles.opsHostSummary;
  heading.dataset["groupKey"] = `host:${host}`;

  const topRow = node("span");
  topRow.className = styles.opsHostHeaderRow;
  const identity = node("span");
  identity.className = styles.opsHostIdentity;
  const chevron = node("span");
  chevron.className = styles.opsHostChevron;
  chevron.setAttribute("aria-hidden", "true");
  const name = node("strong", view.host);
  name.className = styles.opsHostName;
  const count = node("span", `${String(view.runningCount)} ${filtered ? "shown" : "running"}`);
  count.className = styles.opsHostCount;
  identity.append(chevron, name, count);

  if (view.holdReason !== null) {
    const hold = node("span", view.holdReason);
    hold.className = styles.opsHostHold;
    hold.title = `Dispatcher hold active: ${view.holdReason}`;
    identity.append(hold);
  }

  const meta = node("span");
  meta.className = styles.opsHostMeta;
  if (view.heartbeatAgeS !== null) {
    const hb = node("span");
    hb.className = styles.opsHeartbeat;
    hb.classList.toggle(styles.opsStale, view.heartbeatState === "stale");
    const dot = node("span");
    dot.className = styles.opsHeartbeatDot;
    dot.setAttribute("aria-hidden", "true");
    hb.append(
      dot,
      `heartbeat ${duration(view.heartbeatAgeS)}${view.heartbeatState === "stale" ? " (stale)" : ""}`,
    );
    meta.append(hb);
  } else if (view.isDell) {
    const unavailable = node("span", "Slots — · dispatcher unavailable");
    unavailable.className = `${styles.opsHeartbeat} ${styles.opsUnavailable}`;
    meta.append(unavailable);
  } else {
    const expandCue = node("span", "Expand to view jobs");
    expandCue.className = styles.opsExpandCue;
    meta.append(expandCue);
  }

  topRow.append(identity, meta);
  heading.append(topRow);
  if (view.lanes.length > 0) {
    const laneStrip = node("span");
    laneStrip.className = styles.opsLaneStrip;
    const stripLabel = node("span", "Org lanes");
    stripLabel.className = styles.opsLaneStripLabel;
    stripLabel.title =
      "Per-org Signal dispatcher concurrency limits on this host. Lane caps are independent ceilings on a shared host.";
    laneStrip.append(stripLabel, ...view.lanes.map(renderLaneChip));
    heading.append(laneStrip);
  }
  return heading;
}

function renderToolbar(config: ToolbarConfig, ctx: ActivityRenderContext): HTMLElement {
  const bar = node("div");
  bar.className = styles.opsToolbar;
  const left = node("div");
  left.className = styles.opsToolbarLeft;
  left.append(node("h3", config.title));

  const segmented = node("div");
  segmented.className = styles.opsSegmented;
  segmented.setAttribute("role", "group");
  segmented.setAttribute("aria-label", "Group jobs by");
  for (const [mode, label] of [
    ["org", "By org"],
    ["host", "By host"],
  ] as const) {
    const btn = node("button", label);
    btn.type = "button";
    btn.dataset["opsAction"] = `group-${mode}`;
    btn.setAttribute("aria-pressed", String(ctx.state.groupMode === mode));
    btn.addEventListener("click", () => {
      ctx.onSetGroupMode(mode);
    });
    segmented.append(btn);
  }
  left.append(segmented);

  if (config.groupKeys.length > 1) {
    const toggleAll = node("button", config.allOpen ? "Collapse all" : "Expand all");
    toggleAll.type = "button";
    toggleAll.className = styles.opsBulkToggle;
    toggleAll.dataset["opsAction"] = "toggle-all";
    toggleAll.addEventListener("click", () => {
      for (const key of config.groupKeys) {
        if (config.allOpen) {
          ctx.state.opened.delete(key);
          ctx.state.collapsed.add(key);
        } else {
          ctx.state.collapsed.delete(key);
          ctx.state.opened.add(key);
        }
      }
      ctx.onRerender();
    });
    left.append(toggleAll);
  }
  bar.append(left);
  if (config.showLegend) bar.append(renderRuntimeLegend());
  return bar;
}

function renderQueueSection(
  queued: JobViewInput[],
  nowS: number,
  ctx: ActivityRenderContext,
): HTMLElement {
  queued.sort((a, b) => (b.waited_s ?? 0) - (a.waited_s ?? 0));
  const group = node("section");
  group.append(node("h3", `Queued (${String(queued.length)})`));
  if (queued.length === 0) {
    group.append(node("p", "No jobs queued."));
    return group;
  }
  const expanded = ctx.state.showQueue || ctx.statusFilter === "queued";
  const rows = (expanded ? queued : queued.slice(0, 3)).map((job) =>
    buildEnhancedJobRowView(job, { groupMode: "host", nowS }),
  );
  group.append(renderEnhancedJobsTable(rows));
  if (queued.length > 3 && ctx.statusFilter !== "queued") {
    const more = node(
      "button",
      ctx.state.showQueue ? "Show first 3" : `Show ${String(queued.length - 3)} more queued jobs`,
    );
    more.type = "button";
    more.dataset["opsAction"] = "queue-toggle";
    more.addEventListener("click", () => {
      ctx.state.showQueue = !ctx.state.showQueue;
      ctx.onRerender();
    });
    group.append(more);
  }
  return group;
}

function renderRunningByHost(
  running: JobViewInput[],
  hosts: readonly HostLaneInput[],
  nowS: number,
  ctx: ActivityRenderContext,
): HTMLElement {
  const section = node("section");
  const groups = new Map<string, JobViewInput[]>();
  for (const job of running) {
    const { host } = parseJobLocation(job);
    const list = groups.get(host) ?? [];
    list.push(job);
    groups.set(host, list);
  }
  const sortedHosts = [...groups.keys()].sort(
    (a, b) => Number(b.startsWith("dell-")) - Number(a.startsWith("dell-")) || a.localeCompare(b),
  );
  const groupKeys = sortedHosts.map((host) => `host:${host}`);
  const isOpen = (host: string): boolean => {
    const key = `host:${host}`;
    return ctx.state.opened.has(key) || (host.startsWith("dell-") && !ctx.state.collapsed.has(key));
  };
  const allOpen = sortedHosts.length > 0 && sortedHosts.every(isOpen);
  section.append(
    renderToolbar(
      {
        title: `Running (${String(running.length)})`,
        groupKeys,
        allOpen,
        showLegend: running.length > 0,
      },
      ctx,
    ),
  );
  if (running.length === 0) {
    section.append(node("p", "No jobs running."));
    return section;
  }
  for (const host of sortedHosts) {
    const jobs = groups.get(host) ?? [];
    jobs.sort((a, b) => (b.runtime_s ?? 0) - (a.runtime_s ?? 0));
    const key = `host:${host}`;
    const group = node("details");
    group.className = styles.opsHostGroup;
    group.dataset["groupKey"] = key;
    group.open = isOpen(host);
    group.addEventListener("toggle", () => {
      if (group.open) {
        ctx.state.collapsed.delete(key);
        ctx.state.opened.add(key);
      } else {
        ctx.state.opened.delete(key);
        ctx.state.collapsed.add(key);
      }
    });
    const rows = jobs.map((job) => buildEnhancedJobRowView(job, { groupMode: "host", nowS }));
    group.append(
      renderHostSummary(host, jobs.length, hosts, ctx.hasActiveQuery),
      renderEnhancedJobsTable(rows),
    );
    section.append(group);
  }
  return section;
}

const ORG_TITLES: Readonly<Record<string, string>> = {
  failed: "Failed in the past hour",
  finished: "Recently finished",
  queued: "Queued",
  running: "Running",
  over_typical: "Over typical",
};

const ORG_EMPTY: Readonly<Record<string, string>> = {
  queued: "No jobs queued.",
  running: "No jobs running.",
};

function renderOrgGroupsSection(
  jobs: readonly JobViewInput[],
  hosts: readonly HostLaneInput[],
  nowS: number,
  ctx: ActivityRenderContext,
): HTMLElement {
  const section = node("section");
  const orgGroups = buildOrgGroupViews(jobs, hosts, nowS);
  const isNarrowed =
    ctx.hasActiveQuery ||
    ctx.statusFilter === "over_typical" ||
    ctx.statusFilter === "failed" ||
    ctx.statusFilter === "queued";
  const defaultOpen = orgGroups.length <= 1 || isNarrowed;
  const isOpen = (key: string): boolean =>
    ctx.state.opened.has(key) || (defaultOpen && !ctx.state.collapsed.has(key));
  const groupKeys = orgGroups.map((g) => g.key);
  const allOpen = orgGroups.length > 0 && orgGroups.every((g) => isOpen(g.key));
  const titleBase = ORG_TITLES[ctx.statusFilter] ?? "Active";
  const emptyText = ORG_EMPTY[ctx.statusFilter] ?? "No active jobs.";

  section.append(
    renderToolbar(
      {
        title: `${titleBase} (${String(jobs.length)})`,
        groupKeys,
        allOpen,
        showLegend: jobs.length > 0,
      },
      ctx,
    ),
  );
  if (orgGroups.length === 0) {
    section.append(node("p", emptyText));
    return section;
  }
  for (const orgGroup of orgGroups) {
    const details = node("details");
    details.className = `${styles.opsHostGroup} ${styles.opsOrgGroup}`;
    details.dataset["groupKey"] = orgGroup.key;
    details.open = isOpen(orgGroup.key);
    details.addEventListener("toggle", () => {
      if (details.open) {
        ctx.state.collapsed.delete(orgGroup.key);
        ctx.state.opened.add(orgGroup.key);
      } else {
        ctx.state.opened.delete(orgGroup.key);
        ctx.state.collapsed.add(orgGroup.key);
      }
    });
    details.append(
      renderOrgSummary(orgGroup, ctx.hasActiveQuery),
      renderEnhancedJobsTable(orgGroup.rows),
    );
    section.append(details);
  }
  return section;
}

function renderHostModeActivity(
  activity: HTMLElement,
  jobs: readonly JobViewInput[],
  hosts: readonly HostLaneInput[],
  ctx: ActivityRenderContext,
): void {
  const nowS = ctx.feed?.now ?? 0;
  if (ctx.statusFilter === "finished" || ctx.statusFilter === "failed") {
    const sorted = [...jobs].sort((a, b) => (b.completed_at ?? 0) - (a.completed_at ?? 0));
    const rows = sorted.map((job) => buildEnhancedJobRowView(job, { groupMode: "host", nowS }));
    const title =
      ctx.statusFilter === "failed"
        ? "Failed in the past hour"
        : "Recently finished (15m succeeded · 1h failed)";
    activity.replaceChildren(
      renderToolbar({ title, groupKeys: [], allOpen: false, showLegend: rows.length > 0 }, ctx),
      rows.length === 0 ? node("p", "No jobs found.") : renderEnhancedJobsTable(rows),
    );
    return;
  }
  const sections: HTMLElement[] = [];
  if (ctx.statusFilter === "active" || ctx.statusFilter === "queued") {
    sections.push(
      renderQueueSection(
        jobs.filter((job) => job.state === "queued"),
        nowS,
        ctx,
      ),
    );
  }
  if (ctx.statusFilter !== "queued") {
    sections.push(
      renderRunningByHost(
        jobs.filter((job) => job.state === "running"),
        hosts,
        nowS,
        ctx,
      ),
    );
  }
  activity.replaceChildren(...sections);
}

function restoreActivityFocus(
  activity: HTMLElement,
  groupKey: string | undefined,
  action: string | undefined,
): void {
  if (groupKey !== undefined) {
    qs(activity, `summary[data-group-key="${CSS.escape(groupKey)}"]`, HTMLElement)?.focus({
      preventScroll: true,
    });
  } else if (action !== undefined) {
    qs(activity, `button[data-ops-action="${CSS.escape(action)}"]`, HTMLElement)?.focus({
      preventScroll: true,
    });
  }
}

export function renderActivityView(activity: HTMLElement, ctx: ActivityRenderContext): void {
  const activeEl = document.activeElement;
  const inActivity = activeEl instanceof HTMLElement && activity.contains(activeEl);
  const restoreGroupKey = inActivity ? activeEl.dataset["groupKey"] : undefined;
  const restoreAction = inActivity ? activeEl.dataset["opsAction"] : undefined;

  if (typeof ctx.feed?.observed_at !== "number") {
    activity.replaceChildren(
      node("p", "Syncing latest snapshot… Waiting for the GitHub Actions collector."),
    );
    return;
  }
  const { jobs, now: nowS } = ctx.feed;
  const hosts = ctx.feed.hosts ?? [];
  if (jobs.length === 0 && ctx.hasActiveQuery) {
    activity.replaceChildren(node("p", "No jobs match the current filters."));
    return;
  }
  if (ctx.state.groupMode === "org") {
    activity.replaceChildren(renderOrgGroupsSection(jobs, hosts, nowS, ctx));
  } else {
    renderHostModeActivity(activity, jobs, hosts, ctx);
  }
  restoreActivityFocus(activity, restoreGroupKey, restoreAction);
}
