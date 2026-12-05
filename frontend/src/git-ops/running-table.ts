import type { ByHostIsland } from "../app/git-ops/by-host-island";
import type { HostGroupModel, TreeDisclosure } from "../app/git-ops/model";
import { node, placeChildren, qs } from "../git-ops-dom";
import { renderEnhancedJobsTable, renderOrgSummary } from "../git-ops-rows";
import {
  buildEnhancedJobRowView,
  buildHostGroupSummaryView,
  buildHostOrgSubgroups,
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
import { orgKey, scopeKey } from "./org-key";

export interface ActivityRenderContext {
  readonly feed: JobsFeed | null;
  readonly statusFilter: string;
  readonly hasActiveQuery: boolean;
  readonly state: GroupDisclosureState;
  readonly animateSwap?: boolean;
  /** The React By-host tree; it stays mounted across renders. */
  readonly byHost: ByHostIsland;
  readonly onSetGroupMode: (mode: GroupingMode) => void;
  readonly onRerender: () => void;
}

interface ToolbarConfig {
  readonly title: string;
  readonly groupKeys: readonly string[];
  readonly isAllOpen: () => boolean;
  readonly showLegend: () => boolean;
}

interface ToolbarHandle {
  readonly bar: HTMLElement;
  readonly syncBulkLabel: () => void;
  readonly syncLegend: () => void;
}

function renderToolbar(config: ToolbarConfig, ctx: ActivityRenderContext): ToolbarHandle {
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
    ["host", "By host"],
    ["org", "By org"],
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

  let toggleAll: HTMLButtonElement | null = null;
  const syncBulkLabel = (): void => {
    if (toggleAll !== null) {
      toggleAll.textContent = config.isAllOpen() ? "Collapse all" : "Expand all";
    }
  };
  if (config.groupKeys.length > 1) {
    toggleAll = node("button", config.isAllOpen() ? "Collapse all" : "Expand all");
    toggleAll.type = "button";
    toggleAll.className = styles.opsBulkToggle;
    toggleAll.dataset["opsAction"] = "toggle-all";
    toggleAll.addEventListener("click", () => {
      const collapse = config.isAllOpen();
      for (const key of config.groupKeys) {
        if (collapse) {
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
  const legend = renderRuntimeLegend();
  const syncLegend = (): void => {
    legend.hidden = !config.showLegend();
  };
  syncLegend();
  bar.append(legend);
  return { bar, syncBulkLabel, syncLegend };
}

function renderQueueSection(
  queued: JobViewInput[],
  nowS: number,
  ctx: ActivityRenderContext,
): HTMLElement {
  queued.sort((a, b) => (b.waited_s ?? 0) - (a.waited_s ?? 0));
  const group = node("section");
  if (ctx.statusFilter === "queued") {
    const toolbar = renderToolbar(
      {
        title: `Queued (${String(queued.length)})`,
        groupKeys: [],
        isAllOpen: () => false,
        showLegend: () => false,
      },
      ctx,
    );
    group.append(toolbar.bar);
  } else {
    group.append(node("h3", `Queued (${String(queued.length)})`));
  }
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

function setOpen(state: GroupDisclosureState, key: string, open: boolean): void {
  if (open) {
    state.collapsed.delete(key);
    state.opened.add(key);
  } else {
    state.opened.delete(key);
    state.collapsed.add(key);
  }
}

function renderRunningByHost(
  running: JobViewInput[],
  hosts: readonly HostLaneInput[],
  nowS: number,
  ctx: ActivityRenderContext,
): HTMLElement {
  const { section } = ctx.byHost;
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
  const isOpen = (host: string): boolean => {
    const key = `host:${host}`;
    return ctx.state.opened.has(key) || (host.startsWith("dell-") && !ctx.state.collapsed.has(key));
  };
  // Second expansion level: org subgroups inside a host start collapsed so an
  // open host shows only its org summary rows until the user drills in.
  const subgroupsByHost = new Map(
    sortedHosts.map((host) => [
      host,
      buildHostOrgSubgroups(host, groups.get(host) ?? [], hosts, nowS),
    ]),
  );
  const orgKeys = sortedHosts.flatMap((host) =>
    (subgroupsByHost.get(host) ?? []).flatMap((g) => [
      orgKey(host, g.org),
      ...[...new Set(g.rows.map((r) => r.repoFull.split("/")[1] ?? r.repoFull))].map((repo) =>
        scopeKey(host, `${g.org}/${repo}`),
      ),
    ]),
  );
  const groupKeys = [...sortedHosts.map((host) => `host:${host}`), ...orgKeys];
  const isKeyOpen = (key: string): boolean =>
    key.includes("/org:") ? ctx.state.opened.has(key) : isOpen(key.slice("host:".length));
  const toolbar = renderToolbar(
    {
      title: `Running (${String(running.length)})`,
      groupKeys,
      isAllOpen: () => sortedHosts.length > 0 && groupKeys.every(isKeyOpen),
      showLegend: () => running.length > 0 && sortedHosts.some(isOpen),
    },
    ctx,
  );
  const models: HostGroupModel[] = sortedHosts.map((host) => ({
    host,
    contentId: `gitops-host-${encodeURIComponent(host)}`,
    summary: buildHostGroupSummaryView(host, groups.get(host)?.length ?? 0, hosts),
    filtered: ctx.hasActiveQuery,
    orgs: subgroupsByHost.get(host) ?? [],
  }));
  const disclosure: TreeDisclosure = {
    isHostOpen: isOpen,
    setHostOpen: (host, open): void => {
      setOpen(ctx.state, `host:${host}`, open);
      toolbar.syncBulkLabel();
      toolbar.syncLegend();
    },
    isScopeOpen: (host, scope): boolean => ctx.state.opened.has(scopeKey(host, scope)),
    setScopeOpen: (host, scope, open): void => {
      setOpen(ctx.state, scopeKey(host, scope), open);
      toolbar.syncBulkLabel();
    },
  };
  // The tree's container stays in place, so the rows React keeps are never detached.
  placeChildren(
    section,
    running.length === 0
      ? [toolbar.bar, node("p", "No jobs running.")]
      : [toolbar.bar, ctx.byHost.element],
  );
  ctx.byHost.render(models, disclosure, ctx.feed ?? ctx);
  return section;
}

const ORG_TITLES: Readonly<Record<string, string>> = {
  failed: "Failed in the past hour",
  finished: "Recently finished (15m succeeded · 1h failed)",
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
  const titleBase = ORG_TITLES[ctx.statusFilter] ?? "Active";
  const emptyText = ORG_EMPTY[ctx.statusFilter] ?? "No active jobs.";

  const hasVisibleRuntimeBars = (): boolean =>
    ctx.statusFilter !== "queued" &&
    orgGroups.some((g) => isOpen(g.key) && g.rows.some((r) => r.state !== "queued"));

  const toolbar = renderToolbar(
    {
      title: `${titleBase} (${String(jobs.length)})`,
      groupKeys,
      isAllOpen: () => orgGroups.length > 0 && orgGroups.every((g) => isOpen(g.key)),
      showLegend: hasVisibleRuntimeBars,
    },
    ctx,
  );
  section.append(toolbar.bar);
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
      toolbar.syncBulkLabel();
      toolbar.syncLegend();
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
    const toolbar = renderToolbar(
      { title, groupKeys: [], isAllOpen: () => false, showLegend: () => rows.length > 0 },
      ctx,
    );
    activity.replaceChildren(
      toolbar.bar,
      rows.length === 0 ? node("p", "No jobs found.") : renderEnhancedJobsTable(rows),
    );
    return;
  }
  const sections: HTMLElement[] = [];
  const queuedJobs = jobs.filter((job) => job.state === "queued");
  if (ctx.statusFilter === "queued" || (ctx.statusFilter === "active" && queuedJobs.length > 0)) {
    sections.push(renderQueueSection(queuedJobs, nowS, ctx));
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
  placeChildren(activity, sections);
}

function restoreActivityFocus(
  activity: HTMLElement,
  groupKey: string | undefined,
  action: string | undefined,
): void {
  if (groupKey !== undefined) {
    qs(
      activity,
      `:is(summary, button)[data-group-key="${CSS.escape(groupKey)}"]`,
      HTMLElement,
    )?.focus({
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
  if (ctx.animateSwap === true) {
    activity.classList.remove(styles.opsActivityEnter);
    requestAnimationFrame(() => {
      activity.classList.add(styles.opsActivityEnter);
    });
    activity.addEventListener(
      "animationend",
      () => {
        activity.classList.remove(styles.opsActivityEnter);
      },
      { once: true },
    );
  }
  restoreActivityFocus(activity, restoreGroupKey, restoreAction);
}
