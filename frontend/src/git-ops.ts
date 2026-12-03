import { mountTabs } from "./dashboard-tabs";
import { duration } from "./format";
import { renderLaneChip } from "./git-ops-chips";
import { node, option, qs, qsa } from "./git-ops-dom";
import { mountFleetPolicy } from "./git-ops-fleet";
import { mountGitOpsHistory } from "./git-ops-history";
import { collapseCompleted, expandArriving, markCompleted } from "./git-ops-job-motion";
import { createPoller } from "./git-ops-poller";
import { renderEnhancedJobsTable, renderOrgSummary } from "./git-ops-rows";
import styles from "./git-ops.module.css";
import {
  MAX_HEARTBEAT_AGE_S,
  buildEnhancedJobRowView,
  buildHostGroupSummaryView,
  buildOrgGroupViews,
  buildSlotsSummaryView,
  parseJobLocation,
  type GroupingMode,
  type HostLaneInput,
  type JobViewInput,
} from "./git-ops-view";
import { UpdateGate } from "./live-dom";
import { formatRelativeAge } from "./time";

type Job = JobViewInput;
type Host = HostLaneInput;

interface Completion {
  readonly repo: string;
  readonly id: number;
  readonly conclusion: string;
}

interface JobsSummary {
  readonly running: number;
  readonly dell: number;
  readonly hosted: number;
  readonly other?: number;
  readonly queued: number;
  readonly stale_running?: number;
  readonly stale_queued?: number;
  readonly oldest_wait_s: number | null;
  readonly wait_p50_s: number | null;
  readonly wait_p95_s: number | null;
  readonly runtime_p50_s?: number | null;
  readonly runtime_p95_s?: number | null;
  readonly over_typical: number;
  readonly failed: number;
  readonly finished: number;
}

interface Feed {
  readonly observed_at: number | null;
  readonly now: number;
  readonly repositories: readonly string[];
  readonly limited_repositories: readonly string[];
  readonly hosts: readonly Host[] | null;
  readonly host_options: readonly string[];
  readonly summary: JobsSummary;
  readonly filtered_summary?: JobsSummary | null;
  readonly jobs: readonly Job[];
  readonly completions?: readonly Completion[];
}

const POLL_MS = 12000;
const COMPLETION_HOLD_MS = 900;
const jobKey = (job: Pick<Job, "repo" | "id">): string => `${job.repo}#${String(job.id)}`;
const statuses = [
  ["active", "Active"],
  ["queued", "Queued"],
  ["running", "Running"],
  ["finished", "Finished"],
  ["failed", "Failed · 1h"],
  ["over_typical", "Over typical"],
] as const;
const refs = [
  ["", "Any"],
  ["main", "Main"],
  ["merge_group", "Merge group"],
  ["pr", "Pull request"],
  ["branch", "Branch"],
] as const;
const fmt = (seconds: number | null): string => (seconds === null ? "—" : duration(seconds));

function renderRuntimeLegend(): HTMLElement {
  const legend = node("span");
  legend.className = styles.opsRuntimeLegend;
  legend.title =
    "Runtime bars plot elapsed time against each job's recent successful p50 (median) and p95 (95th percentile) durations.";
  const label = node("span", "Runtime markers:");
  const p50Item = node("span");
  p50Item.className = styles.opsLegendItem;
  const p50Swatch = node("span");
  p50Swatch.className = `${styles.opsLegendSwatch} ${styles.opsSwatchP50}`;
  p50Swatch.setAttribute("aria-hidden", "true");
  p50Item.append(p50Swatch, "p50");

  const p95Item = node("span");
  p95Item.className = styles.opsLegendItem;
  const p95Swatch = node("span");
  p95Swatch.className = `${styles.opsLegendSwatch} ${styles.opsSwatchP95}`;
  p95Swatch.setAttribute("aria-hidden", "true");
  p95Item.append(p95Swatch, "p95");

  legend.append(label, p50Item, p95Item);
  return legend;
}

function renderHostSummary(
  host: string,
  runningCount: number,
  hosts: readonly Host[],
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

export interface GitOpsOptions {
  readonly isPaused?: () => boolean;
}

export interface GitOpsHandle {
  notify(): void;
}

export function mountGitOps(root: HTMLElement, mountOptions?: GitOpsOptions): GitOpsHandle {
  const isPaused = mountOptions?.isPaused ?? ((): boolean => false);
  const section = node("section");
  section.className = styles.gitOps;
  const jobsPanel = node("div");
  jobsPanel.className = styles.opsJobsPanel;
  const hostsPanel = node("div");
  const historyPanel = node("div");
  const freshness = node("span");
  freshness.className = styles.opsStatus;
  const viewToTabId: Record<string, string> = {
    jobs: "gitops-jobs",
    fleet: "gitops-hosts",
    audit: "gitops-audit",
  };
  const tabIdToView: Record<string, string> = {
    "gitops-jobs": "jobs",
    "gitops-hosts": "fleet",
    "gitops-audit": "audit",
  };
  const initialView = new URL(window.location.href).searchParams.get("view") ?? "jobs";
  const initialTabId = viewToTabId[initialView] ?? "gitops-jobs";
  const nav = mountTabs(
    [
      { id: "gitops-jobs", label: "Jobs", panel: jobsPanel },
      { id: "gitops-hosts", label: "Fleet policy", panel: hostsPanel },
      { id: "gitops-audit", label: "Audit", panel: historyPanel },
    ],
    node("div"),
    {
      initialId: initialTabId,
      onSelect: (id) => {
        freshness.hidden = id !== "gitops-jobs";
        const url = new URL(window.location.href);
        const slug = tabIdToView[id] ?? "jobs";
        if (slug === "jobs") url.searchParams.delete("view");
        else url.searchParams.set("view", slug);
        window.history.replaceState(window.history.state, "", url);
      },
    },
  );
  freshness.hidden = initialTabId !== "gitops-jobs";
  nav.classList.add(styles.opsNav);
  nav.querySelector('[role="tablist"]')?.setAttribute("aria-label", "GitOps views");
  const jobsTab = nav.querySelector("#tab-gitops-jobs");
  nav.append(freshness);
  section.append(node("h2", "GitOps"), nav, jobsPanel, hostsPanel, historyPanel);
  root.append(section);
  const fleet = mountFleetPolicy(hostsPanel, { isPaused });
  const history = mountGitOpsHistory(historyPanel, { isPaused });

  const status = node("p", "Loading GitHub Actions jobs…");
  status.className = styles.opsStatus;
  status.setAttribute("role", "status");
  const holdNotice = node("p");
  holdNotice.className = `${styles.opsStatus} ${styles.opsHold}`;
  holdNotice.setAttribute("role", "status");
  holdNotice.hidden = true;
  const cards = node("div");
  cards.className = "ops-cards";
  const controls = node("div");
  controls.className = "ops-filters";
  const activity = node("div");
  const gate = new UpdateGate(activity, document, (deferred) => {
    holdNotice.hidden = !deferred;
    holdNotice.textContent = deferred
      ? "Updates paused while hovering — move cursor away to refresh"
      : "";
  });
  const filters = {
    org: node("select"),
    repo: node("select"),
    host: node("select"),
    status: node("select"),
    ref: node("select"),
  };
  const names = { org: "Org", repo: "Repo", host: "Host", status: "Status", ref: "Ref" };
  const search = node("input");
  search.type = "search";
  search.placeholder = "Search jobs (press / · repo: job: actor: workflow: ref: host:)";
  search.title =
    "Filter qualifiers: repo:, job:, actor:, workflow:, ref:, host: (press / to focus)";
  search.setAttribute("aria-label", "Search jobs");
  search.maxLength = 200;
  const clear = node("button", "Clear filters");
  clear.type = "button";
  const defaults = { org: "", repo: "", host: "", status: "active", ref: "" };
  const keys = ["org", "repo", "host", "status", "ref"] as const;
  const filterChips = new Map<keyof typeof filters, HTMLLabelElement>();
  for (const key of keys) {
    const chip = node("label", names[key]);
    chip.append(filters[key]);
    filterChips.set(key, chip);
    controls.append(chip);
  }
  controls.append(search, clear);
  jobsPanel.append(status, holdNotice, cards, controls, activity);
  let feed: Feed | null = null;
  let debounce: number | undefined;
  let pendingCollapseTimer: number | undefined;
  let motionController: AbortController | null = null;
  let motionEpoch = 0;
  let filterVersion = 0;
  let renderedVersion = -1;
  let showQueue = false;
  let groupMode: GroupingMode =
    new URL(window.location.href).searchParams.get("group") === "host" ? "host" : "org";
  const collapsed = new Set<string>();
  const opened = new Set<string>();

  function cancelMotion(): void {
    motionEpoch += 1;
    window.clearTimeout(pendingCollapseTimer);
    pendingCollapseTimer = undefined;
    motionController?.abort();
    motionController = null;
  }

  function updateOptions(
    key: keyof typeof filters,
    values: readonly (readonly [string, string])[],
    selected: string,
  ): void {
    const select = filters[key];
    const options = [...values];
    if (!values.some(([value]) => value === selected)) options.push([selected, selected]);
    if (
      options.length !== select.options.length ||
      options.some(([value, label], index) => {
        const existing = select.options.item(index);
        return existing?.value !== value || existing.textContent !== label;
      })
    ) {
      select.replaceChildren(...options.map(([value, label]) => option(value, label)));
    }
    select.value = selected;
  }

  function syncActiveFilterChips(): void {
    for (const key of keys) {
      const chip = filterChips.get(key);
      if (chip !== undefined) {
        chip.dataset["active"] = String(filters[key].value !== defaults[key]);
      }
    }
  }

  function options(selected: URLSearchParams): void {
    const repos = feed?.repositories ?? [];
    const orgs = [...new Set(repos.map((repo) => repo.split("/")[0] ?? repo))];
    const selectedOrg = selected.get("org") ?? "";
    const filteredRepos =
      selectedOrg === "" ? repos : repos.filter((repo) => repo.startsWith(`${selectedOrg}/`));
    const selectedRepo = selected.get("repo") ?? "";
    const resolvedRepo =
      selectedOrg !== "" && selectedRepo !== "" && !selectedRepo.startsWith(`${selectedOrg}/`)
        ? ""
        : selectedRepo;
    const all = (values: readonly string[]): [string, string][] => [
      ["", "All"],
      ...values.map((value): [string, string] => [value, value]),
    ];
    updateOptions("org", all(orgs), selectedOrg);
    updateOptions("repo", all(filteredRepos), resolvedRepo);
    updateOptions("host", all(feed?.host_options ?? []), selected.get("host") ?? "");
    updateOptions("status", statuses, selected.get("status") ?? "active");
    updateOptions("ref", refs, selected.get("ref") ?? "");
    syncActiveFilterChips();
  }

  function readUrl(): void {
    const values = new URL(window.location.href).searchParams;
    if (!statuses.some(([value]) => value === values.get("status"))) values.delete("status");
    if (!refs.some(([value]) => value === values.get("ref"))) values.delete("ref");
    for (const [key, limit] of [
      ["org", 100],
      ["repo", 200],
      ["host", 150],
    ] as const) {
      const value = values.get(key);
      if (value !== null) values.set(key, value.slice(0, limit));
    }
    options(values);
    search.value = (values.get("q") ?? "").slice(0, 200);
  }

  function query(): URLSearchParams {
    const values = new URLSearchParams();
    for (const key of keys)
      if (filters[key].value !== defaults[key]) values.set(key, filters[key].value);
    if (search.value.trim() !== "") values.set("q", search.value.trim());
    return values;
  }

  function renderCards(data: Feed): void {
    const scoped = data.filtered_summary ?? data.summary;
    const isScoped = data.filtered_summary !== undefined && data.filtered_summary !== null;
    const slotsView = buildSlotsSummaryView(data.hosts);
    const staleRunning = scoped.stale_running ?? 0;
    const staleQueued = scoped.stale_queued ?? 0;
    const otherRunning = scoped.other ?? 0;
    const runningParts = [`${String(scoped.dell)} Dell`, `${String(scoped.hosted)} hosted`];
    if (otherRunning > 0) runningParts.push(`${String(otherRunning)} other`);
    if (staleRunning > 0) runningParts.push(`${String(staleRunning)} stale`);
    if (isScoped) runningParts.push(`of ${String(data.summary.running)} total`);
    const queuedParts = [`Oldest ${fmt(scoped.oldest_wait_s)}`];
    if (staleQueued > 0) queuedParts.push(`${String(staleQueued)} stale`);
    if (isScoped) queuedParts.push(`of ${String(data.summary.queued)} total`);
    const entries = [
      ["Running", scoped.running, runningParts.join(" · "), "running"],
      ["Queued", scoped.queued, queuedParts.join(" · "), "queued"],
      ["Slots busy", slotsView.display, slotsView.caption, ""],
      ["Queue wait", `${fmt(scoped.wait_p50_s)} / ${fmt(scoped.wait_p95_s)}`, "p50 / p95 · 1h", ""],
      [
        "Runtime",
        `${fmt(scoped.runtime_p50_s ?? null)} / ${fmt(scoped.runtime_p95_s ?? null)}`,
        "p50 / p95 · 1h",
        "",
      ],
      ["Over typical", scoped.over_typical, "Runtime >p95 or >2× p50", "over_typical"],
      ["Failed · 1h", scoped.failed, `Of ${String(scoped.finished)} sampled completions`, "failed"],
    ] as const;
    cards.replaceChildren(
      ...entries.map(([label, value, caption, filter]) => {
        const card = node(filter === "" ? "div" : "button");
        if (card instanceof HTMLButtonElement) {
          card.type = "button";
          card.setAttribute("aria-pressed", String(filters.status.value === filter));
          card.addEventListener("click", () => {
            filters.status.value = filters.status.value === filter ? "active" : filter;
            changeFilters();
          });
        }
        card.className = "host-card ops-stat";
        const display = data.observed_at === null && label !== "Slots busy" ? "—" : String(value);
        card.append(node("span", label), node("strong", display), node("small", caption));
        return card;
      }),
    );
  }

  function setGroupMode(next: GroupingMode): void {
    if (groupMode === next) return;
    groupMode = next;
    const url = new URL(window.location.href);
    if (next === "org") url.searchParams.delete("group");
    else url.searchParams.set("group", next);
    window.history.replaceState(window.history.state, "", url);
    renderActivity();
  }

  function renderToolbar(
    title: string,
    groupKeys: readonly string[],
    allOpen: boolean,
    showLegend: boolean,
  ): HTMLElement {
    const bar = node("div");
    bar.className = styles.opsToolbar;

    const left = node("div");
    left.className = styles.opsToolbarLeft;
    left.append(node("h3", title));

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
      btn.setAttribute("aria-pressed", String(groupMode === mode));
      btn.addEventListener("click", () => {
        setGroupMode(mode);
      });
      segmented.append(btn);
    }
    left.append(segmented);

    if (groupKeys.length > 1) {
      const toggleAll = node("button", allOpen ? "Collapse all" : "Expand all");
      toggleAll.type = "button";
      toggleAll.className = styles.opsBulkToggle;
      toggleAll.dataset["opsAction"] = "toggle-all";
      toggleAll.addEventListener("click", () => {
        for (const key of groupKeys) {
          if (allOpen) {
            opened.delete(key);
            collapsed.add(key);
          } else {
            collapsed.delete(key);
            opened.add(key);
          }
        }
        renderActivity();
      });
      left.append(toggleAll);
    }

    bar.append(left);
    if (showLegend) bar.append(renderRuntimeLegend());
    return bar;
  }

  let queueToggleButton: HTMLButtonElement | null = null;

  function renderQueue(queued: Job[], nowS: number): HTMLElement {
    queued.sort((a, b) => (b.waited_s ?? 0) - (a.waited_s ?? 0));
    const group = node("section");
    group.append(node("h3", `Queued (${String(queued.length)})`));
    queueToggleButton = null;
    if (queued.length === 0) {
      group.append(node("p", "No jobs queued."));
      return group;
    }
    const expanded = showQueue || filters.status.value === "queued";
    const rows = (expanded ? queued : queued.slice(0, 3)).map((job) =>
      buildEnhancedJobRowView(job, { groupMode: "host", nowS }),
    );
    group.append(renderEnhancedJobsTable(rows));
    if (queued.length > 3 && filters.status.value !== "queued") {
      const more = node(
        "button",
        showQueue ? "Show first 3" : `Show ${String(queued.length - 3)} more queued jobs`,
      );
      more.type = "button";
      queueToggleButton = more;
      more.addEventListener("click", () => {
        showQueue = !showQueue;
        renderActivity();
        queueToggleButton?.focus();
      });
      group.append(more);
    }
    return group;
  }

  function renderRunningByHost(running: Job[], hosts: readonly Host[], nowS: number): HTMLElement {
    const section = node("section");
    const groups = new Map<string, Job[]>();
    for (const job of running) {
      const { host } = parseJobLocation(job);
      const group = groups.get(host) ?? [];
      group.push(job);
      groups.set(host, group);
    }
    const sortedHosts = [...groups.keys()].sort(
      (a, b) => Number(b.startsWith("dell-")) - Number(a.startsWith("dell-")) || a.localeCompare(b),
    );
    const groupKeys = sortedHosts.map((host) => `host:${host}`);
    const isOpen = (host: string): boolean => {
      const key = `host:${host}`;
      return opened.has(key) || (host.startsWith("dell-") && !collapsed.has(key));
    };
    const allOpen = sortedHosts.length > 0 && sortedHosts.every(isOpen);
    section.append(
      renderToolbar(`Running (${String(running.length)})`, groupKeys, allOpen, running.length > 0),
    );
    if (running.length === 0) {
      section.append(node("p", "No jobs running."));
      return section;
    }
    const filtered = query().size > 0;
    for (const host of sortedHosts) {
      const jobs = groups.get(host) ?? [];
      jobs.sort((a, b) => (b.runtime_s ?? 0) - (a.runtime_s ?? 0));
      const key = `host:${host}`;
      const group = node("details");
      group.className = styles.opsHostGroup;
      group.dataset["groupKey"] = key;
      group.open = isOpen(host);
      const heading = renderHostSummary(host, jobs.length, hosts, filtered);
      group.addEventListener("toggle", () => {
        if (group.open) {
          collapsed.delete(key);
          opened.add(key);
        } else {
          opened.delete(key);
          collapsed.add(key);
        }
      });
      const rows = jobs.map((job) => buildEnhancedJobRowView(job, { groupMode: "host", nowS }));
      group.append(heading, renderEnhancedJobsTable(rows));
      section.append(group);
    }
    return section;
  }

  function renderOrgGroups(
    jobs: readonly Job[],
    hosts: readonly Host[],
    nowS: number,
    title: string,
    emptyText: string,
  ): HTMLElement {
    const section = node("section");
    const orgGroups = buildOrgGroupViews(jobs, hosts, nowS);
    const statusValue = filters.status.value;
    const isNarrowed =
      query().size > 0 ||
      statusValue === "over_typical" ||
      statusValue === "failed" ||
      statusValue === "queued";
    const defaultOpen = orgGroups.length <= 1 || isNarrowed;
    const isOpen = (key: string): boolean =>
      opened.has(key) || (defaultOpen && !collapsed.has(key));
    const groupKeys = orgGroups.map((g) => g.key);
    const allOpen = orgGroups.length > 0 && orgGroups.every((g) => isOpen(g.key));
    section.append(renderToolbar(title, groupKeys, allOpen, jobs.length > 0));
    if (orgGroups.length === 0) {
      section.append(node("p", emptyText));
      return section;
    }
    const filtered = query().size > 0;
    for (const orgGroup of orgGroups) {
      const details = node("details");
      details.className = `${styles.opsHostGroup} ${styles.opsOrgGroup}`;
      details.dataset["groupKey"] = orgGroup.key;
      details.open = isOpen(orgGroup.key);
      const summary = renderOrgSummary(orgGroup, filtered);
      details.addEventListener("toggle", () => {
        if (details.open) {
          collapsed.delete(orgGroup.key);
          opened.add(orgGroup.key);
        } else {
          opened.delete(orgGroup.key);
          collapsed.add(orgGroup.key);
        }
      });
      details.append(summary, renderEnhancedJobsTable(orgGroup.rows));
      section.append(details);
    }
    return section;
  }

  function renderActivity(): void {
    const activeEl = document.activeElement;
    const restoreGroupKey =
      activeEl instanceof HTMLElement && activity.contains(activeEl)
        ? activeEl.dataset["groupKey"]
        : undefined;
    const restoreAction =
      activeEl instanceof HTMLElement && activity.contains(activeEl)
        ? activeEl.dataset["opsAction"]
        : undefined;

    if (typeof feed?.observed_at !== "number") {
      activity.replaceChildren(
        node("p", "Syncing latest snapshot… Waiting for the GitHub Actions collector."),
      );
      return;
    }
    const selected = filters.status.value;
    const jobs = feed.jobs;
    const nowS = feed.now;
    const hosts = feed.hosts ?? [];
    if (jobs.length === 0 && query().size > 0) {
      activity.replaceChildren(node("p", "No jobs match the current filters."));
      return;
    }
    if (groupMode === "org") {
      const title =
        selected === "failed"
          ? `Failed in the past hour (${String(jobs.length)})`
          : selected === "finished"
            ? `Recently finished (${String(jobs.length)})`
            : selected === "queued"
              ? `Queued (${String(jobs.length)})`
              : selected === "running"
                ? `Running (${String(jobs.length)})`
                : selected === "over_typical"
                  ? `Over typical (${String(jobs.length)})`
                  : `Active (${String(jobs.length)})`;
      const emptyText =
        selected === "queued"
          ? "No jobs queued."
          : selected === "running"
            ? "No jobs running."
            : "No active jobs.";
      activity.replaceChildren(renderOrgGroups(jobs, hosts, nowS, title, emptyText));
    } else if (selected === "finished" || selected === "failed") {
      const sorted = [...jobs].sort((a, b) => (b.completed_at ?? 0) - (a.completed_at ?? 0));
      const rows = sorted.map((job) => buildEnhancedJobRowView(job, { groupMode: "host", nowS }));
      const title =
        selected === "failed"
          ? "Failed in the past hour"
          : "Recently finished (15m succeeded · 1h failed)";
      activity.replaceChildren(
        renderToolbar(title, [], false, rows.length > 0),
        rows.length === 0 ? node("p", "No jobs found.") : renderEnhancedJobsTable(rows),
      );
    } else {
      const sections = [];
      if (selected === "active" || selected === "queued") {
        sections.push(
          renderQueue(
            jobs.filter((job) => job.state === "queued"),
            nowS,
          ),
        );
      }
      if (selected !== "queued") {
        sections.push(
          renderRunningByHost(
            jobs.filter((job) => job.state === "running"),
            hosts,
            nowS,
          ),
        );
      }
      activity.replaceChildren(...sections);
    }

    if (restoreGroupKey !== undefined) {
      qs(activity, `summary[data-group-key="${CSS.escape(restoreGroupKey)}"]`, HTMLElement)?.focus({
        preventScroll: true,
      });
    } else if (restoreAction !== undefined) {
      qs(activity, `button[data-ops-action="${CSS.escape(restoreAction)}"]`, HTMLElement)?.focus({
        preventScroll: true,
      });
    }
  }

  function render(data: Feed): void {
    const selection = query();
    feed = data;
    renderedVersion = filterVersion;
    const active = data.filtered_summary ?? data.summary;
    const count = active.running + active.queued;
    const total = data.summary.running + data.summary.queued;
    if (jobsTab !== null) {
      jobsTab.textContent =
        data.observed_at === null
          ? "Jobs"
          : data.filtered_summary !== undefined && data.filtered_summary !== null
            ? `Jobs ${String(count)}/${String(total)}`
            : `Jobs ${String(count)}`;
    }
    options(selection);
    clear.hidden = selection.size === 0;
    renderCards(data);
    renderActivity();
  }

  function renderUpdate(data: Feed, version: number): void {
    if (version !== filterVersion) return;
    cancelMotion();
    const running = new Set(data.jobs.filter((job) => job.state === "running").map(jobKey));
    const completions = new Map(data.completions?.map((job) => [jobKey(job), job.conclusion]));
    const exiting: HTMLTableRowElement[] = [];
    const previous = new Set<string>();
    const animate =
      document.visibilityState === "visible" &&
      renderedVersion === version &&
      typeof feed?.observed_at === "number" &&
      activity.getClientRects().length > 0;
    if (animate) {
      for (const row of qsa(activity, "tr[data-running-job]", HTMLTableRowElement)) {
        const key = row.dataset["runningJob"] ?? "";
        previous.add(key);
        if (
          row.classList.contains(styles.opsJobSuccess) ||
          row.classList.contains(styles.opsJobEnded)
        ) {
          continue;
        }
        const conclusion = completions.get(key);
        if (conclusion === undefined || running.has(key)) continue;
        markCompleted(row, conclusion);
        exiting.push(row);
      }
    }
    const motion = animate ? new AbortController() : null;
    motionController = motion;
    const epoch = motionEpoch;
    const renderNext = (): void => {
      if (version !== filterVersion || epoch !== motionEpoch || motion?.signal.aborted === true) {
        return;
      }
      render(data);
      if (animate && motion !== null && document.visibilityState === "visible") {
        const arriving = qsa(activity, "tr[data-running-job]", HTMLTableRowElement).filter(
          (row) => !previous.has(row.dataset["runningJob"] ?? ""),
        );
        void expandArriving(arriving, motion.signal);
      }
    };
    if (exiting.length === 0) {
      renderNext();
      return;
    }
    pendingCollapseTimer = window.setTimeout(() => {
      pendingCollapseTimer = undefined;
      if (version !== filterVersion || epoch !== motionEpoch || motion?.signal.aborted === true) {
        return;
      }
      void collapseCompleted(exiting, motion?.signal).then(renderNext);
    }, COMPLETION_HOLD_MS);
  }

  async function refresh(signal: AbortSignal): Promise<void> {
    const version = filterVersion;
    try {
      const response = await fetch(`/api/git-ops/jobs?${query().toString()}`, { signal });
      if (!response.ok) throw new Error(String(response.status));
      const data = (await response.json()) as Feed;
      if (signal.aborted) return;
      freshness.textContent =
        data.observed_at === null
          ? "Syncing latest snapshot…"
          : `Collector updated ${formatRelativeAge(data.now - data.observed_at)}`;
      const notices = [];
      if (data.observed_at === null) notices.push("Waiting for the GitHub Actions collector.");
      else if (data.now - data.observed_at > 360)
        notices.push("Collector data is stale. Showing the last snapshot.");
      if (data.limited_repositories.length > 0) {
        notices.push(
          `${String(data.limited_repositories.length)} of ${String(data.repositories.length)} repositories have stale or incomplete data.`,
        );
      }
      if (data.hosts?.some((host) => host.age_s <= MAX_HEARTBEAT_AGE_S) !== true) {
        notices.push("Signal host capacity is unavailable.");
      }
      status.textContent = notices.join(" ");
      status.hidden = notices.length === 0;
      gate.run(() => {
        renderUpdate(data, version);
      });
    } catch {
      if (signal.aborted) return;
      status.hidden = false;
      status.textContent =
        feed === null
          ? "Jobs could not be loaded. Retrying…"
          : "Jobs could not be refreshed. Showing the last successful update.";
    }
  }

  readUrl();
  clear.hidden = query().size === 0;
  const jobsPoller = createPoller({
    panel: jobsPanel,
    intervalMs: POLL_MS,
    isPaused,
    run: refresh,
  });

  function changeFilters(): void {
    const values = query();
    const url = new URL(window.location.href);
    for (const key of [...keys, "q"]) {
      url.searchParams.delete(key);
      const value = values.get(key);
      if (value !== null) url.searchParams.set(key, value);
    }
    window.history.replaceState(window.history.state, "", url);
    clear.hidden = values.size === 0;
    syncActiveFilterChips();
    showQueue = false;
    filterVersion += 1;
    cancelMotion();
    jobsPoller.abort();
    window.clearTimeout(debounce);
    debounce = window.setTimeout(() => {
      jobsPoller.triggerNow({ abortInFlight: true, ignorePause: true });
    }, 200);
  }

  filters.org.addEventListener("change", () => {
    options(query());
    changeFilters();
  });
  for (const key of keys) {
    if (key !== "org") filters[key].addEventListener("change", changeFilters);
  }
  search.addEventListener("input", changeFilters);
  clear.addEventListener("click", () => {
    options(new URLSearchParams());
    search.value = "";
    changeFilters();
  });
  const onPopState = (): void => {
    if (!root.isConnected) {
      window.removeEventListener("popstate", onPopState);
      return;
    }
    const before = query().toString();
    readUrl();
    if (query().toString() !== before) {
      changeFilters();
    }
  };
  window.addEventListener("popstate", onPopState);
  const onKeyDown = (event: KeyboardEvent): void => {
    if (!root.isConnected) {
      document.removeEventListener("keydown", onKeyDown);
      return;
    }
    if (
      event.key !== "/" ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      jobsPanel.closest("[hidden]") !== null
    ) {
      return;
    }
    const target = event.target;
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement ||
      (target instanceof HTMLElement && target.isContentEditable)
    ) {
      return;
    }
    event.preventDefault();
    search.focus();
  };
  document.addEventListener("keydown", onKeyDown);
  const onVisibilityCancelMotion = (): void => {
    if (!root.isConnected) {
      cancelMotion();
      document.removeEventListener("visibilitychange", onVisibilityCancelMotion);
      return;
    }
    if (document.visibilityState !== "visible") {
      cancelMotion();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityCancelMotion);
  return {
    notify(): void {
      if (!root.isConnected || document.visibilityState !== "visible") return;
      if (root.closest("[hidden]") !== null || isPaused()) return;
      jobsPoller.notify();
      fleet.notify();
      history.notify();
    },
  };
}
