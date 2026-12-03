import { mountTabs } from "./dashboard-tabs";
import { duration } from "./format";
import { node, option, table } from "./git-ops-dom";
import { mountFleetPolicy } from "./git-ops-fleet";
import { mountGitOpsHistory } from "./git-ops-history";
import { collapseCompleted, expandArriving, markCompleted } from "./git-ops-job-motion";
import {
  FRESH_HEARTBEAT_S,
  MAX_HEARTBEAT_AGE_S,
  buildHostGroupSummaryView,
  buildRuntimeMetricView,
  type HostLaneInput,
  type HostLaneView,
} from "./git-ops-view";
import { UpdateGate } from "./live-dom";
import { formatRelativeAge } from "./time";

interface Job {
  readonly id: number;
  readonly run_id: number;
  readonly repo: string;
  readonly workflow: string | null;
  readonly name: string;
  readonly branch: string | null;
  readonly conclusion: string | null;
  readonly runner_name: string | null;
  readonly runner: string | null;
  readonly placement: string;
  readonly html_url: string | null;
  readonly head_sha: string | null;
  readonly actor: string | null;
  readonly pr_number: number | null;
  readonly labels: readonly string[];
  readonly ref: string;
  readonly state: "queued" | "running" | "finished";
  readonly host: string;
  readonly stale: boolean;
  readonly completed_at: number | null;
  readonly waited_s: number | null;
  readonly runtime_s: number | null;
  readonly typical_s: number | null;
  readonly p95_s?: number | null;
  readonly baseline_samples?: number;
  readonly steps: readonly (readonly [string, string, string | null])[];
}

type Host = HostLaneInput;

interface Completion {
  readonly repo: string;
  readonly id: number;
  readonly conclusion: string;
}

interface Feed {
  readonly observed_at: number | null;
  readonly now: number;
  readonly repositories: readonly string[];
  readonly limited_repositories: readonly string[];
  readonly hosts: readonly Host[] | null;
  readonly host_options: readonly string[];
  readonly summary: {
    readonly running: number;
    readonly dell: number;
    readonly hosted: number;
    readonly queued: number;
    readonly oldest_wait_s: number | null;
    readonly wait_p50_s: number | null;
    readonly wait_p95_s: number | null;
    readonly runtime_p50_s?: number | null;
    readonly runtime_p95_s?: number | null;
    readonly over_typical: number;
    readonly failed: number;
    readonly finished: number;
  };
  readonly jobs: readonly Job[];
  readonly completions?: readonly Completion[];
}

const POLL_MS = 12000;
const COMPLETION_HOLD_MS = 900;
const jobKey = (job: Pick<Job, "repo" | "id">): string => `${job.repo}#${String(job.id)}`;
const DELL_RUNNER = /^(dell-[a-z0-9]+)(?:-dyn-(.+))?/i;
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

function location(job: Job): { host: string; slot: string } {
  const match = DELL_RUNNER.exec(job.runner_name ?? job.runner ?? "");
  return {
    host: match?.[1]?.toLowerCase() ?? job.host,
    slot: match?.[2]?.replace(/-jit-[0-9a-f]{16}$/i, "") ?? "—",
  };
}

type BarTone = "" | "ops-slots" | "ops-warning" | "ops-bar-stale";

function bar(label: string, value: number, max: number, tone: BarTone): HTMLElement {
  const result = node("span");
  result.className = tone === "" ? "ops-bar" : `ops-bar ${tone}`;
  const track = node("progress");
  track.max = Math.max(max, 1);
  track.value = Math.min(value, track.max);
  track.setAttribute("aria-label", label);
  result.append(track);
  return result;
}

function timing(seconds: number | null): HTMLElement {
  const result = node("span");
  result.className = "ops-timing";
  if (seconds !== null) {
    const label = `Waited ${duration(seconds)}`;
    result.title = label;
    result.append(bar(label, seconds, 300, seconds >= 120 ? "ops-warning" : ""));
  }
  result.append(node("span", fmt(seconds)));
  return result;
}

function link(text: string, href: string): HTMLAnchorElement {
  const result = node("a", text);
  result.href = href;
  return result;
}

function jobLinks(job: Job): HTMLElement {
  const result = node("span");
  result.className = "ops-links";
  const run = `https://github.com/${job.repo}/actions/runs/${String(job.run_id)}`;
  const logs = `${run}/job/${String(job.id)}`;
  // Only accept the GitHub job URL for this run, even for collector-supplied links.
  const jobUrl = job.html_url?.startsWith(`${logs}#`) === true ? job.html_url : logs;
  result.append(link("Run ↗", run), link("Logs ↗", jobUrl));
  return result;
}

function jobRepo(job: Job): HTMLElement {
  const label = node("strong", job.repo);
  if (job.stale) label.append(node("small", " · stale"));
  return label;
}

function jobRef(job: Job): HTMLElement {
  const label = node("span");
  if (job.pr_number !== null) {
    label.append(
      link(
        `PR #${String(job.pr_number)}`,
        `https://github.com/${job.repo}/pull/${String(job.pr_number)}`,
      ),
    );
  } else {
    label.append(job.ref === "merge_group" ? "merge group" : (job.branch ?? "—"));
  }
  if (job.head_sha !== null) {
    const sha = node("code", job.head_sha.slice(0, 7));
    sha.title = job.head_sha;
    label.append(" ", sha);
  }
  return label;
}

function workflow(job: Job): string {
  return job.workflow === null ? job.name : `${job.workflow} › ${job.name}`;
}

function currentStep(job: Job): string {
  const index = job.steps.findIndex((step) => step[1] === "in_progress");
  const step = job.steps[index];
  return step === undefined ? "—" : `${String(index + 1)}/${String(job.steps.length)} ${step[0]}`;
}

function renderRuntime(job: Job): HTMLElement {
  const view = buildRuntimeMetricView({
    elapsedS: job.runtime_s,
    p50S: job.typical_s,
    p95S: job.p95_s ?? null,
    samples: job.baseline_samples ?? 0,
  });
  const container = node("div");
  container.className = `ops-runtime ops-runtime-${view.band}`;
  container.title = view.tooltip;

  const mainRow = node("div");
  mainRow.className = "ops-runtime-main";
  const elapsed = node("span", view.primaryText);
  elapsed.className = "ops-runtime-value";
  mainRow.append(elapsed);

  if (view.scaleMaxS !== null && view.fillPct !== null && view.p50Pct !== null) {
    const track = node("span");
    track.className = "ops-runtime-track";
    track.setAttribute("role", "img");
    track.setAttribute("aria-label", view.ariaLabel);

    if (view.p95Pct !== null) {
      const p95Band = node("span");
      p95Band.className = "ops-runtime-p95-band";
      p95Band.style.left = `${String(view.p50Pct)}%`;
      p95Band.style.width = `${String(Math.max(0, view.p95Pct - view.p50Pct))}%`;
      track.append(p95Band);
    }

    const fill = node("span");
    fill.className = "ops-runtime-fill";
    fill.style.width = `${String(view.fillPct)}%`;
    track.append(fill);

    const p50Marker = node("span");
    p50Marker.className = "ops-runtime-marker ops-marker-p50 ops-baseline";
    p50Marker.style.left = `${String(view.p50Pct)}%`;
    track.append(p50Marker);

    if (view.p95Pct !== null) {
      const p95Marker = node("span");
      p95Marker.className = "ops-runtime-marker ops-marker-p95";
      p95Marker.style.left = `${String(view.p95Pct)}%`;
      track.append(p95Marker);
    }

    mainRow.append(track);
  }

  if (view.statusTag !== null) {
    const tag = node("span", view.statusTag);
    tag.className = "ops-runtime-tag";
    mainRow.append(tag);
  }

  container.append(mainRow);

  if (view.baselineText !== null) {
    const meta = node("span", view.baselineText);
    meta.className = "ops-runtime-meta";
    container.append(meta);
  }

  return container;
}

function renderRuntimeLegend(): HTMLElement {
  const legend = node("span");
  legend.className = "ops-runtime-legend";
  legend.title =
    "Runtime bars plot elapsed time against each job's recent successful p50 (median) and p95 (95th percentile) durations.";
  const label = node("span", "Runtime markers:");
  const p50Item = node("span");
  p50Item.className = "ops-legend-item";
  const p50Swatch = node("span");
  p50Swatch.className = "ops-legend-swatch ops-swatch-p50";
  p50Swatch.setAttribute("aria-hidden", "true");
  p50Item.append(p50Swatch, "p50");

  const p95Item = node("span");
  p95Item.className = "ops-legend-item";
  const p95Swatch = node("span");
  p95Swatch.className = "ops-legend-swatch ops-swatch-p95";
  p95Swatch.setAttribute("aria-hidden", "true");
  p95Item.append(p95Swatch, "p95");

  legend.append(label, p50Item, p95Item);
  return legend;
}

function renderLaneChip(lane: HostLaneView): HTMLElement {
  const chip = node("span");
  chip.className = "ops-lane-chip";
  chip.classList.toggle("ops-stale", lane.stale);
  chip.title = lane.tooltip;

  const primary = node("span");
  primary.className = "ops-lane-primary";

  const name = node("span", lane.lane);
  name.className = "ops-lane-name";

  const tone: BarTone = lane.stale
    ? "ops-bar-stale"
    : lane.nearCapacity
      ? "ops-warning"
      : "ops-slots";
  const progress = bar(lane.ariaLabel, lane.busy, lane.max, tone);

  const slots = node("span", lane.slotsLabel);
  slots.className = "ops-lane-slots";

  primary.append(name, progress, slots);
  chip.append(primary);

  if (lane.starting > 0 || lane.queued > 0) {
    const tags = node("span");
    tags.className = "ops-lane-tags";
    if (lane.starting > 0) {
      const starting = node("span", `+${String(lane.starting)} starting`);
      starting.className = "ops-lane-tag ops-lane-starting";
      tags.append(starting);
    }
    if (lane.queued > 0) {
      const queued = node("span", `${String(lane.queued)} queued`);
      queued.className = "ops-lane-tag ops-lane-queued";
      tags.append(queued);
    }
    chip.append(tags);
  }

  return chip;
}

function renderHostSummary(
  host: string,
  runningCount: number,
  hosts: readonly Host[],
  filtered: boolean,
): HTMLElement {
  const view = buildHostGroupSummaryView(host, runningCount, hosts);
  const heading = node("summary");
  heading.className = "ops-host-summary";

  const topRow = node("span");
  topRow.className = "ops-host-header-row";

  const identity = node("span");
  identity.className = "ops-host-identity";
  const chevron = node("span");
  chevron.className = "ops-host-chevron";
  chevron.setAttribute("aria-hidden", "true");
  const name = node("strong", view.host);
  name.className = "ops-host-name";
  const count = node("span", `${String(view.runningCount)} ${filtered ? "shown" : "running"}`);
  count.className = "ops-host-count";
  identity.append(chevron, name, count);

  if (view.holdReason !== null) {
    const hold = node("span", view.holdReason);
    hold.className = "ops-host-hold";
    hold.title = `Dispatcher hold active: ${view.holdReason}`;
    identity.append(hold);
  }

  const meta = node("span");
  meta.className = "ops-host-meta";
  if (view.heartbeatAgeS !== null) {
    const hb = node("span");
    hb.className = "ops-heartbeat";
    hb.classList.toggle("ops-stale", view.heartbeatState === "stale");
    const dot = node("span");
    dot.className = "ops-heartbeat-dot";
    dot.setAttribute("aria-hidden", "true");
    hb.append(
      dot,
      `heartbeat ${duration(view.heartbeatAgeS)}${view.heartbeatState === "stale" ? " (stale)" : ""}`,
    );
    meta.append(hb);
  } else if (view.isDell) {
    const unavailable = node("span", "Slots — · dispatcher unavailable");
    unavailable.className = "ops-heartbeat ops-unavailable";
    meta.append(unavailable);
  }

  topRow.append(identity, meta);
  heading.append(topRow);

  if (view.lanes.length > 0) {
    const laneStrip = node("span");
    laneStrip.className = "ops-lane-strip";
    const stripLabel = node("span", "Org lanes");
    stripLabel.className = "ops-lane-strip-label";
    stripLabel.title =
      "Per-org Signal dispatcher concurrency limits on this host. Lane caps are independent ceilings on a shared host.";
    laneStrip.append(stripLabel, ...view.lanes.map(renderLaneChip));
    heading.append(laneStrip);
  }

  return heading;
}

export interface GitOpsHandle {
  notify(): void;
}

export function mountGitOps(root: HTMLElement): GitOpsHandle {
  const section = node("section");
  section.className = "git-ops";
  const jobsPanel = node("div");
  const hostsPanel = node("div");
  const historyPanel = node("div");
  const nav = mountTabs(
    [
      { id: "gitops-jobs", label: "Jobs", panel: jobsPanel },
      { id: "gitops-hosts", label: "Hosts", panel: hostsPanel },
      { id: "gitops-audit", label: "Audit", panel: historyPanel },
    ],
    node("div"),
  );
  nav.classList.add("ops-nav");
  nav.querySelector('[role="tablist"]')?.setAttribute("aria-label", "GitOps views");
  const jobsTab = nav.querySelector("#tab-gitops-jobs");
  const freshness = node("span");
  freshness.className = "ops-status";
  nav.append(freshness);
  section.append(node("h2", "GitOps"), nav, jobsPanel, hostsPanel, historyPanel);
  root.append(section);
  mountFleetPolicy(hostsPanel);
  const history = mountGitOpsHistory(historyPanel);

  const status = node("p", "Loading GitHub Actions jobs…");
  status.className = "ops-status";
  status.setAttribute("role", "status");
  const holdNotice = node("p");
  holdNotice.className = "ops-status ops-hold";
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
  search.placeholder = "Search jobs (repo:soldr actor:…)";
  search.setAttribute("aria-label", "Search jobs");
  search.maxLength = 200;
  const clear = node("button", "Clear filters");
  clear.type = "button";
  const defaults = { org: "", repo: "", host: "", status: "active", ref: "" };
  const keys = Object.keys(filters) as (keyof typeof filters)[];
  for (const key of keys) {
    const chip = node("label", names[key]);
    chip.append(filters[key]);
    controls.append(chip);
  }
  controls.append(search, clear);
  jobsPanel.append(status, holdNotice, cards, controls, activity);
  let feed: Feed | null = null;
  let request: AbortController | null = null;
  let debounce: number | undefined;
  let pendingCollapseTimer: number | undefined;
  let motionController: AbortController | null = null;
  let motionEpoch = 0;
  let filterVersion = 0;
  let renderedVersion = -1;
  let showQueue = false;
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

  function options(selected: URLSearchParams): void {
    const repos = feed?.repositories ?? [];
    const orgs = [...new Set(repos.map((repo) => repo.split("/")[0] ?? repo))];
    const all = (values: readonly string[]): [string, string][] => [
      ["", "All"],
      ...values.map((value): [string, string] => [value, value]),
    ];
    updateOptions("org", all(orgs), selected.get("org") ?? "");
    updateOptions("repo", all(repos), selected.get("repo") ?? "");
    updateOptions("host", all(feed?.host_options ?? []), selected.get("host") ?? "");
    updateOptions("status", statuses, selected.get("status") ?? "active");
    updateOptions("ref", refs, selected.get("ref") ?? "");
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
    const stats = data.summary;
    const hosts = data.hosts?.filter((host) => host.age_s <= MAX_HEARTBEAT_AGE_S) ?? [];
    const stale = hosts.some((host) => host.age_s > FRESH_HEARTBEAT_S);
    const slotsCaption =
      hosts.length === 0
        ? "Capacity unavailable"
        : stale
          ? "Last reported lane slots"
          : "Lane slots";
    const slots =
      hosts.length > 0
        ? `${String(hosts.reduce((sum, host) => sum + host.busy, 0))} / ${String(hosts.reduce((sum, host) => sum + host.max, 0))}`
        : "—";
    const entries = [
      [
        "Running",
        stats.running,
        `${String(stats.dell)} Dell · ${String(stats.hosted)} hosted`,
        "running",
      ],
      ["Queued", stats.queued, `Oldest ${fmt(stats.oldest_wait_s)}`, "queued"],
      ["Slots busy", slots, slotsCaption, ""],
      ["Queue wait", `${fmt(stats.wait_p50_s)} / ${fmt(stats.wait_p95_s)}`, "p50 / p95 · 1h", ""],
      [
        "Runtime",
        `${fmt(stats.runtime_p50_s ?? null)} / ${fmt(stats.runtime_p95_s ?? null)}`,
        "p50 / p95 · 1h",
        "",
      ],
      ["Over typical", stats.over_typical, "Runtime >2× p50", "over_typical"],
      ["Failed · 1h", stats.failed, `Of ${String(stats.finished)} sampled completions`, "failed"],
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

  function renderQueue(queued: Job[]): HTMLElement {
    queued.sort((a, b) => (b.waited_s ?? 0) - (a.waited_s ?? 0));
    const group = node("section");
    group.append(node("h3", `Queued (${String(queued.length)})`));
    if (queued.length === 0) {
      group.append(node("p", "No jobs queued."));
      return group;
    }
    group.append(
      table(
        ["Repository", "Workflow › Job", "Ref / Commit", "Actor", "Labels", "Waiting", "Links"],
        (showQueue ? queued : queued.slice(0, 3)).map((job) => [
          jobRepo(job),
          workflow(job),
          jobRef(job),
          job.actor ?? "—",
          job.labels.join(", ") || "—",
          timing(job.waited_s),
          jobLinks(job),
        ]),
      ),
    );
    if (queued.length > 3) {
      const more = node(
        "button",
        showQueue ? "Show first 3" : `Show ${String(queued.length - 3)} more queued jobs`,
      );
      more.type = "button";
      more.addEventListener("click", () => {
        showQueue = !showQueue;
        renderActivity();
        activity.querySelector<HTMLButtonElement>("section > button")?.focus();
      });
      group.append(more);
    }
    return group;
  }

  function renderRunning(running: Job[], hosts: readonly Host[]): HTMLElement {
    const section = node("section");
    const sectionHeader = node("div");
    sectionHeader.className = "ops-section-header";
    sectionHeader.append(node("h3", `Running (${String(running.length)})`));
    if (running.length > 0) sectionHeader.append(renderRuntimeLegend());
    section.append(sectionHeader);
    if (running.length === 0) {
      section.append(node("p", "No jobs running."));
      return section;
    }
    const filtered = query().size > 0;
    const groups = new Map<string, Job[]>();
    for (const job of running) {
      const { host } = location(job);
      const group = groups.get(host) ?? [];
      group.push(job);
      groups.set(host, group);
    }
    for (const host of [...groups.keys()].sort(
      (a, b) => Number(b.startsWith("dell-")) - Number(a.startsWith("dell-")) || a.localeCompare(b),
    )) {
      const jobs = groups.get(host) ?? [];
      jobs.sort((a, b) => (b.runtime_s ?? 0) - (a.runtime_s ?? 0));
      const group = node("details");
      group.className = "ops-host-group";
      group.open = opened.has(host) || (host.startsWith("dell-") && !collapsed.has(host));
      const heading = renderHostSummary(host, jobs.length, hosts, filtered);
      group.addEventListener("toggle", () => {
        if (group.open) {
          collapsed.delete(host);
          opened.add(host);
        } else {
          opened.delete(host);
          collapsed.add(host);
        }
      });
      const runningTable = table(
        [
          "Repository",
          "Workflow › Job",
          "Ref / Commit",
          "Actor",
          "Slot",
          "Waited",
          "Runtime",
          "Current step",
          "Links",
        ],
        jobs.map((job) => [
          jobRepo(job),
          workflow(job),
          jobRef(job),
          job.actor ?? "—",
          node("code", location(job).slot),
          node("code", fmt(job.waited_s)),
          renderRuntime(job),
          currentStep(job),
          jobLinks(job),
        ]),
      );
      for (const [index, row] of runningTable.querySelectorAll("tbody tr").entries()) {
        const job = jobs[index];
        if (job !== undefined) row.setAttribute("data-running-job", jobKey(job));
      }
      group.append(heading, runningTable);
      section.append(group);
    }
    return section;
  }

  function renderActivity(): void {
    if (typeof feed?.observed_at !== "number") {
      activity.replaceChildren(
        node("p", "Syncing latest snapshot… Waiting for the GitHub Actions collector."),
      );
      return;
    }
    const selected = filters.status.value;
    const jobs = feed.jobs;
    if (jobs.length === 0 && query().size > 0) {
      activity.replaceChildren(node("p", "No jobs match the current filters."));
      return;
    }
    if (selected === "finished" || selected === "failed") {
      const rows = [...jobs].sort((a, b) => (b.completed_at ?? 0) - (a.completed_at ?? 0));
      const heading = node("div");
      heading.className = "ops-section-header";
      heading.append(
        node("h3", selected === "failed" ? "Failed in the past hour" : "Recently finished"),
      );
      if (rows.length > 0) heading.append(renderRuntimeLegend());
      activity.replaceChildren(
        heading,
        table(
          ["Repository", "Workflow › Job", "Ref / Commit", "Result", "Runtime", "Links"],
          rows.map((job) => [
            jobRepo(job),
            workflow(job),
            jobRef(job),
            job.conclusion ?? "—",
            renderRuntime(job),
            jobLinks(job),
          ]),
        ),
      );
      return;
    }
    const sections = [];
    if (selected === "active" || selected === "queued") {
      sections.push(renderQueue(jobs.filter((job) => job.state === "queued")));
    }
    if (selected !== "queued") {
      sections.push(
        renderRunning(
          jobs.filter((job) => job.state === "running"),
          feed.hosts ?? [],
        ),
      );
    }
    activity.replaceChildren(...sections);
  }

  function render(data: Feed): void {
    const selection = query();
    feed = data;
    renderedVersion = filterVersion;
    const count = data.summary.running + data.summary.queued;
    if (jobsTab !== null)
      jobsTab.textContent = data.observed_at === null ? "Jobs" : `Jobs ${String(count)}`;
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
      for (const row of activity.querySelectorAll<HTMLTableRowElement>("tr[data-running-job]")) {
        const key = row.dataset["runningJob"] ?? "";
        previous.add(key);
        if (row.classList.contains("ops-job-success") || row.classList.contains("ops-job-ended")) {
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
        const arriving = [
          ...activity.querySelectorAll<HTMLTableRowElement>("tr[data-running-job]"),
        ].filter((row) => !previous.has(row.dataset["runningJob"] ?? ""));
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

  async function refresh(): Promise<void> {
    if (request !== null) return;
    const controller = new AbortController();
    request = controller;
    const version = filterVersion;
    try {
      const response = await fetch(`/api/git-ops/jobs?${query().toString()}`, {
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(String(response.status));
      const data = (await response.json()) as Feed;
      if (controller.signal.aborted) return;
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
      if (controller.signal.aborted) return;
      status.hidden = false;
      status.textContent =
        feed === null
          ? "Jobs could not be loaded. Retrying…"
          : "Jobs could not be refreshed. Showing the last successful update.";
    } finally {
      if (request === controller) request = null;
    }
  }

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
    showQueue = false;
    filterVersion += 1;
    cancelMotion();
    request?.abort();
    request = null;
    window.clearTimeout(debounce);
    debounce = window.setTimeout(() => {
      void refresh();
    }, 200);
  }

  for (const select of Object.values(filters)) select.addEventListener("change", changeFilters);
  search.addEventListener("input", changeFilters);
  clear.addEventListener("click", () => {
    options(new URLSearchParams());
    search.value = "";
    changeFilters();
  });
  window.addEventListener("popstate", () => {
    readUrl();
    changeFilters();
  });
  const onVisibilityChange = (): void => {
    if (!root.isConnected) {
      cancelMotion();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      return;
    }
    if (document.visibilityState === "visible") {
      void refresh();
    } else {
      cancelMotion();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  readUrl();
  clear.hidden = query().size === 0;
  void refresh();
  let sseDebounce: number | undefined;
  const pollTimer = window.setInterval(() => {
    if (!root.isConnected) {
      cancelMotion();
      window.clearInterval(pollTimer);
      window.clearTimeout(sseDebounce);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      return;
    }
    if (document.visibilityState === "visible") void refresh();
  }, POLL_MS);
  return {
    notify(): void {
      if (!root.isConnected || document.visibilityState !== "visible") return;
      if (root.closest("[hidden]") !== null) return;
      if (!jobsPanel.hasAttribute("hidden")) {
        window.clearTimeout(sseDebounce);
        sseDebounce = window.setTimeout(() => {
          sseDebounce = undefined;
          void refresh();
        }, 250);
      }
      history.notify();
    },
  };
}
