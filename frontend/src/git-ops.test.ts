// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

import { mountGitOps } from "./git-ops";
import { createGroupDisclosureState, pruneDisclosureState } from "./git-ops/state";

const now = 1000;
const job = {
  id: 1,
  run_id: 100,
  repo: "forge-ci/soldr",
  workflow: "CI",
  name: "lint",
  branch: "main",
  conclusion: null,
  runner_name: "dell-jw22zc3-dyn-forge-ci-7-jit-0123456789abcdef",
  runner: null,
  placement: "Dell",
  html_url: "https://github.com/forge-ci/soldr/actions/runs/100/job/1#step:2:1",
  head_sha: "1234567890",
  actor: "tester",
  pr_number: null,
  labels: [],
  ref: "main",
  state: "running",
  host: "dell-jw22zc3",
  stale: false,
  completed_at: null,
  waited_s: 10,
  runtime_s: 100,
  typical_s: 40,
  steps: [
    ["Setup", "completed", "success"],
    ["Lint", "in_progress", null],
  ],
};

const queued = {
  ...job,
  state: "queued",
  host: "Unassigned",
  runner_name: null,
  runtime_s: null,
};
const feed = {
  observed_at: now - 30,
  now,
  repositories: ["forge-ci/soldr"],
  limited_repositories: [],
  hosts: [{ host: "dell-jw22zc3", lane: "forge-ci", busy: 1, max: 24, age_s: 4, queued: 0 }],
  host_options: ["dell-jw22zc3", "Unassigned"],
  summary: {
    running: 1,
    dell: 1,
    hosted: 0,
    queued: 2,
    oldest_wait_s: 210,
    wait_p50_s: 14,
    wait_p95_s: 29,
    over_typical: 1,
    failed: 0,
    finished: 0,
  },
  jobs: [
    { ...queued, id: 2, name: "short wait", waited_s: 20 },
    job,
    { ...queued, id: 3, name: "long wait", waited_s: 210 },
  ],
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
});

it("opens Jobs by default in runner->org hierarchy, sorts the queue and joins a Dell running job to its host and slot", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(feed)));
  const root = document.createElement("div");
  document.body.append(root);
  mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);
  expect(root.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Jobs 3");
  const allRows = root.querySelectorAll("#panel-gitops-jobs tbody tr");
  expect(allRows).toHaveLength(5);
  expect(allRows[0]?.textContent).toContain("long wait");
  expect(allRows[1]?.textContent).toContain("short wait");
  expect(allRows[2]?.getAttribute("data-host-org")).toBe("forge-ci");
  expect(allRows[2]?.textContent).toContain("forge-ci");
  expect(allRows[3]?.hasAttribute("data-host-repo")).toBe(true);
  expect(allRows[4]?.hasAttribute("data-parent-repo")).toBe(true);
  expect(allRows[4]?.textContent).toContain("forge-ci-7");
  expect(allRows[4]?.textContent).toContain("2/2");
  expect(allRows[4]?.textContent).toContain("Lint");
  expect(root.querySelector('[data-ops="host-summary"]')?.textContent).toContain("1/24 slots");
  expect(allRows[4]?.querySelector("a[href$='/actions/runs/100']")).not.toBeNull();
  expect(allRows[4]?.querySelector("a[href$='#step:2:1']")).not.toBeNull();
  expect(allRows[4]?.querySelector("[data-ops=marker-p50]")).not.toBeNull();

  // Switching to Org view renders the org summary with 1/24 lane pill.
  root.querySelector<HTMLButtonElement>('button[data-ops-action="group-org"]')?.click();
  expect(root.querySelector('[data-ops="org-summary"]')?.textContent).toContain("1/24");
});

it("uses URL filters, polls every 12 seconds, and shows empty and refresh error states", async () => {
  vi.useFakeTimers();
  window.history.replaceState(null, "", "/?org=forge-ci&status=queued");
  const fetchJobs = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ...feed, jobs: [] }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({ ...feed, hosts: null, limited_repositories: ["forge-ci/soldr"] }),
    );
  vi.stubGlobal("fetch", fetchJobs);
  const root = document.createElement("div");
  document.body.append(root);
  mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchJobs).toHaveBeenCalledWith(
    "/api/git-ops/jobs?org=forge-ci&status=queued",
    expect.anything(),
  );
  expect(root.textContent).toContain("No jobs match");
  await vi.advanceTimersByTimeAsync(12000);
  expect(fetchJobs).toHaveBeenCalledTimes(2);
  expect(root.textContent).toContain("Showing the last successful update");
  const clear = [...root.querySelectorAll("button")].find(
    (button) => button.textContent === "Clear filters",
  );
  clear?.click();
  await vi.advanceTimersByTimeAsync(200);
  expect(window.location.search).toBe("");
  expect(fetchJobs).toHaveBeenLastCalledWith("/api/git-ops/jobs?", expect.anything());
  expect(root.textContent).not.toContain("No jobs match");
  expect(root.textContent).toContain("1 of 1 repositories have stale or incomplete data");
  expect(root.querySelector('[data-ops="stale-banner"]')).not.toBeNull();
  expect(root.textContent).toContain("Signal host capacity is unavailable");
  expect(root.querySelector('[data-ops="host-summary"]')?.textContent).toContain("Slots —");
  root.querySelector<HTMLButtonElement>('button[data-ops-action="group-org"]')?.click();
  expect(root.querySelector('[data-ops="org-summary"]')?.textContent).toContain("lanes —");
});

it("shows stale slots across dispatcher lanes when heartbeats are stale", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      Response.json({
        ...feed,
        hosts: [
          { host: "dell-jw22zc3", lane: "forge-ci", busy: 0, max: 24, age_s: 52, queued: 0 },
          { host: "dell-jw22zc3", lane: "talos-hq", busy: 2, max: 8, age_s: 52, queued: 0 },
        ],
      }),
    ),
  );
  const root = document.createElement("div");
  document.body.append(root);
  mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);
  const card = [...root.querySelectorAll("[data-ui=stat]")].find((el) =>
    el.textContent.includes("Slots busy"),
  );
  expect(card?.textContent).toContain("2");
  expect(card?.textContent).not.toContain("2 / 32");
  expect(card?.textContent).toContain("2 lanes · 1 host · stale");
  expect(root.querySelector('[data-ops="host-summary"]')?.textContent).toContain("talos-hq");
});

it("labels unavailable capacity when all heartbeats have expired", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(
        Response.json({ ...feed, hosts: feed.hosts.map((host) => ({ ...host, age_s: 121 })) }),
      ),
  );
  const root = document.createElement("div");
  document.body.append(root);
  mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);
  const card = [...root.querySelectorAll("[data-ui=stat]")].find((el) =>
    el.textContent.includes("Slots busy"),
  );
  expect(card?.textContent).toContain("Capacity unavailable");
  expect(card?.textContent).not.toContain("1 / 24");
});

it("pauses polling while hidden, skips hidden animations, and refreshes when visible again", async () => {
  vi.useFakeTimers();
  let visibility: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  const animateSpy = vi.fn(() => ({
    cancel: vi.fn(),
    finished: new Promise<Animation>(() => {
      return undefined;
    }),
  }));
  Element.prototype.animate = animateSpy as unknown as typeof Element.prototype.animate;

  const completedFeed = {
    ...feed,
    jobs: feed.jobs.filter((entry) => entry.state !== "running"),
    completions: [{ id: 1, run_id: 100, repo: "forge-ci/soldr", conclusion: "success" }],
  };
  const fetchJobs = vi
    .fn()
    .mockResolvedValueOnce(Response.json(feed))
    .mockResolvedValueOnce(Response.json(completedFeed));
  vi.stubGlobal("fetch", fetchJobs);

  const root = document.createElement("div");
  document.body.append(root);
  mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchJobs).toHaveBeenCalledTimes(1);

  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(36000);
  expect(fetchJobs).toHaveBeenCalledTimes(1);
  expect(animateSpy).not.toHaveBeenCalled();

  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchJobs).toHaveBeenCalledTimes(2);
});

it("clears stale pre-restart job rows and shows syncing state when observed_at becomes null", async () => {
  vi.useFakeTimers();
  const coldFeed = {
    ...feed,
    observed_at: null,
    jobs: [],
    summary: {
      running: 0,
      dell: 0,
      hosted: 0,
      queued: 0,
      oldest_wait_s: null,
      wait_p50_s: null,
      wait_p95_s: null,
      over_typical: 0,
      failed: 0,
      finished: 0,
    },
  };
  const fetchJobs = vi
    .fn()
    .mockResolvedValueOnce(Response.json(feed))
    .mockResolvedValueOnce(Response.json(coldFeed));
  vi.stubGlobal("fetch", fetchJobs);

  const root = document.createElement("div");
  document.body.append(root);
  mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);
  expect(root.querySelectorAll("#panel-gitops-jobs tbody tr").length).toBeGreaterThan(0);

  await vi.advanceTimersByTimeAsync(12000);
  expect(root.querySelectorAll("#panel-gitops-jobs tbody tr")).toHaveLength(0);
  expect(root.textContent).toContain("Syncing latest snapshot…");
  expect(root.textContent).not.toContain("long wait");
});

it("refreshes promptly on SSE gitops notification with burst debouncing", async () => {
  vi.useFakeTimers();
  const fetchJobs = vi.fn().mockImplementation(() => Promise.resolve(Response.json(feed)));
  vi.stubGlobal("fetch", fetchJobs);

  const root = document.createElement("div");
  document.body.append(root);
  const handle = mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchJobs).toHaveBeenCalledTimes(1);

  // Burst of 3 SSE invalidations coalesces into 1 immediate refresh after 250ms debounce.
  handle.notify();
  handle.notify();
  handle.notify();
  await vi.advanceTimersByTimeAsync(250);
  expect(fetchJobs).toHaveBeenCalledTimes(2);

  // Hidden ancestor suppresses SSE refresh.
  root.hidden = true;
  handle.notify();
  await vi.advanceTimersByTimeAsync(300);
  expect(fetchJobs).toHaveBeenCalledTimes(2);
});

it("shows UpdateGate deferral notice while focused inside a job table and flushes on leave", async () => {
  vi.useFakeTimers();
  const updatedFeed = {
    ...feed,
    observed_at: now - 2,
    jobs: [{ ...queued, id: 9, name: "brand new queued job", waited_s: 5 }, job],
  };
  const fetchJobs = vi
    .fn()
    .mockResolvedValueOnce(Response.json(feed))
    .mockResolvedValueOnce(Response.json(updatedFeed));
  vi.stubGlobal("fetch", fetchJobs);

  const root = document.createElement("div");
  document.body.append(root);
  const handle = mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);

  const tableLink = root.querySelector<HTMLAnchorElement>("#panel-gitops-jobs table a");
  expect(tableLink).not.toBeNull();
  tableLink?.focus();
  expect(document.activeElement).toBe(tableLink);

  handle.notify();
  await vi.advanceTimersByTimeAsync(250);
  expect(fetchJobs).toHaveBeenCalledTimes(2);

  // Update is deferred while focus sits inside the table; indicator is visible.
  const hold = root.querySelector<HTMLElement>('[data-ops="hold"]');
  expect(hold?.hidden).toBe(false);
  expect(hold?.textContent).toContain("Updates paused while hovering");
  expect(root.textContent).not.toContain("brand new queued job");

  // Leaving the table flushes the buffered update and hides the indicator.
  tableLink?.blur();
  tableLink?.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
  expect(hold?.hidden).toBe(true);
  expect(root.textContent).toContain("brand new queued job");
});

it("renders atomic org lane chips with a single host heartbeat and distinct p50/p95 runtime markers", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      Response.json({
        ...feed,
        hosts: [
          {
            host: "dell-jw22zc3",
            lane: "forge-ci",
            busy: 14,
            starting: 2,
            max: 24,
            age_s: 17,
            queued: 2,
          },
          {
            host: "dell-jw22zc3",
            lane: "talos-hq",
            busy: 5,
            starting: 0,
            max: 12,
            age_s: 17,
            queued: 0,
          },
        ],
        summary: {
          ...feed.summary,
          runtime_p50_s: 900,
          runtime_p95_s: 2100,
        },
        jobs: [
          {
            ...job,
            runtime_s: 2640,
            typical_s: 1080,
            p95_s: 2520,
            baseline_samples: 14,
          },
          {
            ...job,
            id: 2,
            name: "no-baseline-job",
            runtime_s: 3840,
            typical_s: null,
            p95_s: null,
            baseline_samples: 0,
          },
        ],
      }),
    ),
  );

  const root = document.createElement("div");
  document.body.append(root);
  mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);

  root.querySelector<HTMLButtonElement>('button[data-ops-action="group-host"]')?.click();
  const summary = root.querySelector('[data-ops="host-summary"]');
  expect(summary?.querySelectorAll('[data-ops="heartbeat"]')).toHaveLength(1);
  expect(summary?.querySelector('[data-ops="heartbeat"]')?.textContent).toContain("heartbeat 17s");

  const chips = summary?.querySelectorAll('[data-ops="lane-chip"]') ?? [];
  expect(chips).toHaveLength(2);
  expect(chips[0]?.textContent).toContain("forge-ci");
  expect(chips[0]?.textContent).toContain("14/24 slots");
  expect(chips[0]?.textContent).toContain("+2 starting");
  expect(chips[0]?.textContent).toContain("2 queued");
  expect(chips[1]?.textContent).toContain("talos-hq");
  expect(chips[1]?.textContent).toContain("5/12 slots");
  expect(chips[1]?.textContent).not.toContain("0 queued");

  const runtimeCard = [...root.querySelectorAll("[data-ui=stat]")].find((el) =>
    el.textContent.includes("Runtime"),
  );
  expect(runtimeCard?.textContent).toContain("15m / 35m");
  expect(runtimeCard?.textContent).toContain("p50 / p95");

  expect(root.querySelector('[data-ops="runtime-legend"]')?.textContent).toContain("p50");
  expect(root.querySelector('[data-ops="runtime-legend"]')?.textContent).toContain("p95");
  expect(root.querySelector('[data-ops="marker-p50"]')).not.toBeNull();
  expect(root.querySelector('[data-ops="marker-p95"]')).not.toBeNull();
  expect(root.textContent).toContain("p50 18m · p95 42m");
  expect(root.textContent).toContain("no baseline");
});

it("respects Pause updates and stops polling when hidden in another tab", async () => {
  vi.useFakeTimers();
  let paused = false;
  const fetchJobs = vi.fn().mockImplementation(() => Promise.resolve(Response.json(feed)));
  vi.stubGlobal("fetch", fetchJobs);

  const root = document.createElement("div");
  document.body.append(root);
  const handle = mountGitOps(root, { isPaused: () => paused });
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchJobs).toHaveBeenCalledTimes(1);

  // Pausing suppresses both interval polling and SSE notifications.
  paused = true;
  handle.notify();
  await vi.advanceTimersByTimeAsync(24_000);
  expect(fetchJobs).toHaveBeenCalledTimes(1);

  // Resuming re-enables notify and polling.
  paused = false;
  handle.notify();
  await vi.advanceTimersByTimeAsync(250);
  expect(fetchJobs).toHaveBeenCalledTimes(2);

  // Hiding the top-level GitOps tab stops background polling.
  root.hidden = true;
  await vi.advanceTimersByTimeAsync(24_000);
  expect(fetchJobs).toHaveBeenCalledTimes(2);
});

it("renames Hosts sub-tab to Fleet policy, opens external links in new tabs, and cascades Org to Repo", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(() =>
      Promise.resolve(
        Response.json({
          ...feed,
          repositories: ["forge-ci/soldr", "forge-ci/reld", "talos-hq/clud"],
        }),
      ),
    ),
  );
  const root = document.createElement("div");
  document.body.append(root);
  mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);

  expect(root.querySelector("#tab-gitops-hosts")?.textContent).toBe("Fleet policy");
  const externalLink = root.querySelector<HTMLAnchorElement>("#panel-gitops-jobs tbody a");
  expect(externalLink?.target).toBe("_blank");
  expect(externalLink?.rel).toContain("noopener");

  const selects = root.querySelectorAll<HTMLSelectElement>("[data-ops-region=filters] select");
  const orgSelect = selects[0];
  const repoSelect = selects[1];
  expect(orgSelect).toBeDefined();
  expect(repoSelect).toBeDefined();
  if (orgSelect !== undefined && repoSelect !== undefined) {
    orgSelect.value = "talos-hq";
    orgSelect.dispatchEvent(new Event("change", { bubbles: true }));
    const repoValues = [...repoSelect.options].map((opt) => opt.value);
    expect(repoValues).toEqual(["", "talos-hq/clud"]);
  }
});

it("collapses multi-org groups by default, persists user expand across refreshes, and switches to Host mode without refetching", async () => {
  vi.useFakeTimers();
  const multiOrgFeed = {
    ...feed,
    repositories: ["forge-ci/soldr", "talos-hq/clud"],
    hosts: [
      { host: "dell-fsx3mn2", lane: "forge-ci", busy: 14, max: 24, age_s: 12, queued: 1 },
      { host: "dell-fsx3mn2", lane: "talos-hq", busy: 5, max: 12, age_s: 12, queued: 0 },
    ],
    jobs: [job, { ...job, id: 10, repo: "talos-hq/clud", name: "clud-test" }],
  };
  const fetchJobs = vi.fn().mockImplementation(() => Promise.resolve(Response.json(multiOrgFeed)));
  vi.stubGlobal("fetch", fetchJobs);

  const root = document.createElement("div");
  document.body.append(root);
  mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchJobs).toHaveBeenCalledTimes(1);

  expect(root.querySelectorAll("tr[data-host-org]")).toHaveLength(2);
  expect(root.querySelectorAll("tr[data-parent-repo]")).toHaveLength(2);
  root.querySelector<HTMLButtonElement>('button[data-ops-action="group-org"]')?.click();
  expect(fetchJobs).toHaveBeenCalledTimes(1);
  expect(window.location.hash).toContain("group=org");

  const groups = root.querySelectorAll<HTMLDetailsElement>('[data-ops="org-group"]');
  expect(groups).toHaveLength(2);
  expect(groups[0]?.open).toBe(false);
  expect(groups[1]?.open).toBe(false);

  // Expanding first org persists across the next 12s poll.
  const firstGroup = groups[0];
  if (firstGroup !== undefined) {
    firstGroup.open = true;
    firstGroup.dispatchEvent(new Event("toggle"));
  }
  await vi.advanceTimersByTimeAsync(12_000);
  expect(fetchJobs).toHaveBeenCalledTimes(2);
  const refreshedGroups = root.querySelectorAll<HTMLDetailsElement>('[data-ops="org-group"]');
  expect(refreshedGroups[0]?.open).toBe(true);
  expect(refreshedGroups[1]?.open).toBe(false);

  // Switching back to Host mode re-renders client-side without extra fetch and drops group=org from hash.
  root.querySelector<HTMLButtonElement>('button[data-ops-action="group-host"]')?.click();
  expect(fetchJobs).toHaveBeenCalledTimes(2);
  expect(window.location.hash).not.toContain("group=org");
});

it("coalesces rapid SSE refreshes during a completion hold without starving renderFeed", async () => {
  vi.useFakeTimers();
  Element.prototype.animate = vi.fn(() => ({
    cancel: vi.fn(),
    finished: Promise.resolve({} as Animation),
  })) as unknown as typeof Element.prototype.animate;

  const job2 = { ...job, id: 20, name: "build-b" };
  const job3 = { ...job, id: 30, name: "build-c" };
  const initialFeed = { ...feed, jobs: [job, job2] };
  const afterJob1Done = {
    ...feed,
    observed_at: now - 10,
    jobs: [job2],
    completions: [{ id: 1, repo: "forge-ci/soldr", conclusion: "success" }],
  };
  const afterSseBurst = {
    ...feed,
    observed_at: now - 5,
    jobs: [job3],
    completions: [
      { id: 1, repo: "forge-ci/soldr", conclusion: "success" },
      { id: 20, repo: "forge-ci/soldr", conclusion: "success" },
    ],
  };

  const fetchJobs = vi
    .fn()
    .mockResolvedValueOnce(Response.json(initialFeed))
    .mockResolvedValueOnce(Response.json(afterJob1Done))
    .mockResolvedValueOnce(Response.json(afterSseBurst));
  vi.stubGlobal("fetch", fetchJobs);

  const root = document.createElement("div");
  document.body.append(root);
  const handle = mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);
  // Simulate visible layout geometry so completion animations engage.
  const activity = root.querySelector<HTMLElement>("#panel-gitops-jobs > div:last-child");
  if (activity !== null) {
    activity.getClientRects = (): DOMRectList =>
      [new DOMRect(0, 0, 800, 400)] as unknown as DOMRectList;
  }

  // First SSE notification marks job #1 completed and starts the 900ms hold.
  handle.notify();
  await vi.advanceTimersByTimeAsync(250);
  expect(fetchJobs).toHaveBeenCalledTimes(2);
  expect(root.querySelector('[data-job-result="success"]')).not.toBeNull();

  // Second SSE notification arrives mid-hold (250ms later) — must NOT cancel/starve renderFeed.
  handle.notify();
  await vi.advanceTimersByTimeAsync(250);
  expect(fetchJobs).toHaveBeenCalledTimes(3);

  // Once the initial 900ms hold + collapse finishes, the latest coalesced feed (build-c) renders.
  await vi.advanceTimersByTimeAsync(1000);
  expect(root.textContent).toContain("build-c");
  expect(root.textContent).not.toContain("build-b");
  expect(root.querySelector('[data-job-result="success"]')).toBeNull();
});

it("prunes stale disclosure keys across refreshes so opened/collapsed sets stay bounded", async () => {
  const state = createGroupDisclosureState("https://example.com/");
  state.opened.add("org:active-org");
  state.opened.add("org:retired-org");
  state.collapsed.add("host:dell-live");
  state.collapsed.add("host:dell-retired");
  pruneDisclosureState(state, new Set(["org:active-org", "host:dell-live"]));
  expect([...state.opened]).toEqual(["org:active-org"]);
  expect([...state.collapsed]).toEqual(["host:dell-live"]);

  vi.useFakeTimers();
  const twoOrgs = {
    ...feed,
    repositories: ["forge-ci/soldr", "talos-hq/clud"],
    jobs: [job, { ...job, id: 10, repo: "talos-hq/clud", name: "clud-test" }],
  };
  const oneOrg = {
    ...feed,
    observed_at: now - 10,
    repositories: ["forge-ci/soldr"],
    jobs: [job],
  };
  const fetchJobs = vi
    .fn()
    .mockResolvedValueOnce(Response.json(twoOrgs))
    .mockResolvedValueOnce(Response.json(oneOrg))
    .mockResolvedValueOnce(Response.json(twoOrgs));
  vi.stubGlobal("fetch", fetchJobs);

  window.history.replaceState(null, "", "/#gitops?group=org");
  const root = document.createElement("div");
  document.body.append(root);
  const handle = mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);

  // User opens talos-hq group while both orgs are present.
  const groups = root.querySelectorAll<HTMLDetailsElement>('[data-ops="org-group"]');
  const talosGroup = [...groups].find((el) => el.dataset["groupKey"] === "org:talos-hq");
  expect(talosGroup).toBeDefined();
  if (talosGroup !== undefined) {
    talosGroup.open = true;
    talosGroup.dispatchEvent(new Event("toggle"));
  }

  // Next poll drops talos-hq -> disclosure key is pruned.
  await vi.advanceTimersByTimeAsync(10_000);
  // Subsequent poll brings talos-hq back -> starts collapsed by default again.
  await vi.advanceTimersByTimeAsync(10_000);
  const returnedTalos = [
    ...root.querySelectorAll<HTMLDetailsElement>('[data-ops="org-group"]'),
  ].find((el) => el.dataset["groupKey"] === "org:talos-hq");
  expect(returnedTalos?.open).toBe(false);
  handle.dispose();
});

it("unwraps active exiting motion clips on visibility hide mid-collapse", async () => {
  vi.useFakeTimers();
  let visibility: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  // Keep WAAPI animations pending so collapseCompleted stays mid-flight.
  Element.prototype.animate = vi.fn(() => ({
    cancel: vi.fn(),
    finished: new Promise<Animation>(() => undefined),
  })) as unknown as typeof Element.prototype.animate;

  const job2 = { ...job, id: 20, name: "build-b" };
  const initialFeed = { ...feed, jobs: [job, job2] };
  const afterJob1Done = {
    ...feed,
    observed_at: now - 10,
    jobs: [job2],
    completions: [{ id: 1, repo: "forge-ci/soldr", conclusion: "success" }],
  };
  const fetchJobs = vi
    .fn()
    .mockResolvedValueOnce(Response.json(initialFeed))
    .mockResolvedValueOnce(Response.json(afterJob1Done));
  vi.stubGlobal("fetch", fetchJobs);

  const root = document.createElement("div");
  document.body.append(root);
  const handle = mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);
  const activity = root.querySelector<HTMLElement>("#panel-gitops-jobs > div:last-child");
  if (activity !== null) {
    activity.getClientRects = (): DOMRectList =>
      [new DOMRect(0, 0, 800, 400)] as unknown as DOMRectList;
  }

  handle.notify();
  await vi.advanceTimersByTimeAsync(250);
  // Advance past 900ms completion hold so collapseCompleted wraps cells in .opsJobMotionClip.
  await vi.advanceTimersByTimeAsync(900);
  expect(root.querySelectorAll("[data-motion-clip]").length).toBeGreaterThan(0);

  // Hiding the tab cancels motion and synchronously unwraps all motion clips.
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  expect(root.querySelectorAll("[data-motion-clip]")).toHaveLength(0);
  handle.dispose();
});

it("clears pending filter debounce on visibility hide and unregisters all listeners on dispose()", async () => {
  vi.useFakeTimers();
  let visibility: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });

  const fetchJobs = vi.fn().mockImplementation(() => Promise.resolve(Response.json(feed)));
  vi.stubGlobal("fetch", fetchJobs);

  const root = document.createElement("div");
  document.body.append(root);
  const handle = mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchJobs).toHaveBeenCalledTimes(1);

  const search = root.querySelector<HTMLInputElement>('#panel-gitops-jobs input[type="search"]');
  expect(search).not.toBeNull();

  // Verify `/` shortcut focuses search before dispose.
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
  expect(document.activeElement).toBe(search);
  search?.blur();

  // Typing arms the 200ms filter debounce; hiding cancels it before firing.
  if (search !== null) {
    search.value = "lint";
    search.dispatchEvent(new Event("input", { bubbles: true }));
  }
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(300);
  expect(fetchJobs).toHaveBeenCalledTimes(1);

  // Restore visibility, arm another filter debounce, then dispose().
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  const callsBeforeDispose = fetchJobs.mock.calls.length;
  if (search !== null) {
    search.value = "other";
    search.dispatchEvent(new Event("input", { bubbles: true }));
  }
  handle.dispose();

  // Pending debounce, future polls, notify(), popstate, and `/` shortcut are all inert after dispose.
  await vi.advanceTimersByTimeAsync(30_000);
  handle.notify();
  await vi.advanceTimersByTimeAsync(500);
  window.history.replaceState(null, "", "/?q=after-dispose");
  window.dispatchEvent(new PopStateEvent("popstate"));
  await vi.advanceTimersByTimeAsync(500);
  expect(fetchJobs).toHaveBeenCalledTimes(callsBeforeDispose);

  document.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
  expect(document.activeElement).not.toBe(search);
});

it("handles all 7 KPI card clicks with immediate pressed feedback, hides runtime legend on Queued, and expands stale repos", async () => {
  vi.useFakeTimers();
  const fetchJobs = vi.fn().mockImplementation(() =>
    Promise.resolve(
      Response.json({
        ...feed,
        repositories: ["forge-ci/soldr", "forge-ci/reld"],
        limited_repositories: ["forge-ci/reld"],
        summary: {
          ...feed.summary,
          failed: 2,
          finished: 50,
          runtime_p50_s: 60,
          runtime_p95_s: 1200,
        },
      }),
    ),
  );
  vi.stubGlobal("fetch", fetchJobs);

  const root = document.createElement("div");
  document.body.append(root);
  const handle = mountGitOps(root);
  await vi.advanceTimersByTimeAsync(0);

  // All 7 KPI cards are real interactive buttons.
  const kpiButtons = root.querySelectorAll<HTMLButtonElement>(
    "[data-ops-region=kpi] button[data-ui=stat]",
  );
  expect(kpiButtons).toHaveLength(7);

  // Failed card displays consistent failure rate % and 1h window in sublabel.
  const failedCard = root.querySelector<HTMLButtonElement>('button[data-kpi-id="failed"]');
  expect(failedCard?.textContent).toContain("4.0% of 50 · 1h");

  // Clicking Queued immediately sets aria-pressed="true" and updates hash without waiting for poll.
  const queuedCard = root.querySelector<HTMLButtonElement>('button[data-kpi-id="queued"]');
  queuedCard?.click();
  expect(queuedCard?.getAttribute("aria-pressed")).toBe("true");
  expect(window.location.hash).toContain("status=queued");
  await vi.advanceTimersByTimeAsync(0);

  // Runtime legend is hidden when viewing Queued jobs.
  const legend = root.querySelector<HTMLElement>('[data-ops="runtime-legend"]');
  expect(legend?.hidden).toBe(true);

  // Clicking Runtime filters to finished completions.
  const runtimeCard = root.querySelector<HTMLButtonElement>('button[data-kpi-id="runtime"]');
  runtimeCard?.click();
  expect(runtimeCard?.getAttribute("aria-pressed")).toBe("true");
  expect(window.location.hash).toContain("status=finished");

  // Clicking Slots busy navigates to the Fleet policy sub-tab (#gitops/fleet).
  const slotsCard = root.querySelector<HTMLButtonElement>('button[data-kpi-id="slots_busy"]');
  slotsCard?.click();
  expect(window.location.hash).toBe("#gitops/fleet");
  expect(root.querySelector("#tab-gitops-hosts")?.getAttribute("aria-selected")).toBe("true");

  // Stale repo alert banner renders expandable affected repo chip.
  expect(root.querySelector('[data-ops="stale-banner"]')?.textContent).toContain("forge-ci/reld");
  handle.dispose();
});
