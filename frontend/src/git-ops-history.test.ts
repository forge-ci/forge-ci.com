// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

import {
  buildRepoJobIndex,
  AUDIT_EVENTS,
  mountGitOpsHistory,
  resolveEventRepository,
} from "./git-ops-history";
import type { GitOpsHistoryFeed, GitOpsHistoryRepo, GitOpsRunnerEvent } from "./git-ops/schemas";

function makeRepo(index: number, jobsPerRepo: number, baseTime: number): GitOpsHistoryRepo {
  const jobs = [];
  for (let j = 0; j < jobsPerRepo; j += 1) {
    const startedAt = baseTime + index * 10 + j * 1000;
    jobs.push({
      id: index * 100 + j,
      run_id: 1000 + index * 100 + j,
      attempt: 1,
      workflow: "CI",
      title: `Run ${String(j)}`,
      branch: "main",
      name: `job-${String(j % 5)}`,
      status: "completed",
      conclusion: "success",
      runner: `dell-host${String(index % 4)}-dyn-${String(j % 3)}`,
      placement: "Dell" as const,
      created_at: startedAt - 5,
      started_at: startedAt,
      completed_at: startedAt + 60,
      steps: [],
    });
  }
  return {
    name: `forge-ci/repo-${String(index)}`,
    observed_at: baseTime + 5000,
    partial: false,
    jobs,
  };
}

function makeEvent(
  id: number,
  repoIndex: number,
  jobIndex: number,
  baseTime: number,
  phase: "started" | "finished" = "started",
): GitOpsRunnerEvent {
  const startedAt = baseTime + repoIndex * 10 + jobIndex * 1000;
  return {
    id: `ev-${String(id)}`,
    host: `dell-host${String(repoIndex % 4)}`,
    repo: null,
    runner: `dyn-runner-${String(jobIndex % 3)}`,
    job: `job-${String(jobIndex % 5)}`,
    phase,
    result: phase === "finished" ? "success" : null,
    observed_at: phase === "started" ? startedAt + 2 : startedAt + 62,
  };
}

function makeFeed(
  repos: readonly GitOpsHistoryRepo[],
  events: readonly GitOpsRunnerEvent[],
  now = 2_000_000,
): GitOpsHistoryFeed {
  return {
    now,
    actions: {
      observed_at: now - 10,
      repositories: [...repos],
    },
    runner_events: [...events],
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
});

it("correlates 500 events across 20 repos via the O(1) indexed map accurately", () => {
  const baseTime = 1_700_000_000;
  const repos: GitOpsHistoryRepo[] = [];
  for (let r = 0; r < 20; r += 1) {
    repos.push(makeRepo(r, 10, baseTime));
  }
  const events: GitOpsRunnerEvent[] = [];
  const expected: string[] = [];
  for (let i = 0; i < 500; i += 1) {
    const repoIdx = i % 20;
    const jobIdx = Math.floor(i / 20) % 10;
    const phase = i % 2 === 0 ? "started" : "finished";
    events.push(makeEvent(i, repoIdx, jobIdx, baseTime, phase));
    expected.push(`forge-ci/repo-${String(repoIdx)}`);
  }

  const index = buildRepoJobIndex(repos);
  const resolved = events.map((event) => resolveEventRepository(event, index));
  expect(resolved).toEqual(expected);

  // Explicit repo wins without index lookup; >300s distance falls back to em-dash.
  const explicit = resolveEventRepository(
    { ...makeEvent(999, 0, 0, baseTime), repo: "custom/explicit" },
    index,
  );
  expect(explicit).toBe("custom/explicit");

  const stale = resolveEventRepository(
    { ...makeEvent(1000, 0, 0, baseTime), observed_at: baseTime - 500 },
    index,
  );
  expect(stale).toBe("—");
});

it("debounces search input by 150ms and filters pre-resolved events", async () => {
  vi.useFakeTimers();
  const baseTime = 1_700_000_000;
  const repos = [makeRepo(0, 2, baseTime), makeRepo(1, 2, baseTime)];
  const events = [
    makeEvent(0, 0, 0, baseTime, "started"),
    makeEvent(1, 1, 1, baseTime, "finished"),
  ];
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(makeFeed(repos, events))));

  const root = document.createElement("div");
  document.body.append(root);
  const handle = mountGitOpsHistory(root);
  await vi.advanceTimersByTimeAsync(0);

  const search = root.querySelector<HTMLInputElement>('input[type="search"]');
  expect(search).not.toBeNull();
  const eventRows = (): NodeListOf<HTMLTableRowElement> =>
    root.querySelectorAll("section:last-of-type tbody tr");
  expect(eventRows()).toHaveLength(2);

  if (search !== null) {
    search.value = "repo-";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(100);
    // Still debounced: both rows remain before 150ms elapses.
    expect(eventRows()).toHaveLength(2);

    // Updating query resets the 150ms window.
    search.value = "repo-1";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(100);
    expect(eventRows()).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(50);
    expect(eventRows()).toHaveLength(1);
    expect(eventRows()[0]?.textContent).toContain("forge-ci/repo-1");
  }

  handle.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("caps expanded event rendering at AUDIT_EVENTS.maxAll (500) with a truncation notice", async () => {
  vi.useFakeTimers();
  // Happy DOM scans every existing row on insertRow(), even when appending.
  // Keep real table rows while avoiding that quadratic emulator cost.
  const insertRow = Reflect.get(HTMLTableSectionElement.prototype, "insertRow");
  const insertRowSpy = vi
    .spyOn(HTMLTableSectionElement.prototype, "insertRow")
    .mockImplementation(function (this: HTMLTableSectionElement, index = -1) {
      if (index !== -1) return insertRow.call(this, index);
      return this.appendChild(this.ownerDocument.createElement("tr"));
    });
  const baseTime = 1_700_000_000;
  const repos = [makeRepo(0, 5, baseTime)];
  const events: GitOpsRunnerEvent[] = [];
  for (let i = 0; i < AUDIT_EVENTS.maxAll + 75; i += 1) {
    events.push({
      id: `ev-${String(i)}`,
      host: "dell-host0",
      repo: "forge-ci/repo-0",
      runner: "dyn-runner-0",
      job: "job-0",
      phase: "started",
      result: null,
      observed_at: baseTime + i,
    });
  }
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(makeFeed(repos, events))));

  const root = document.createElement("div");
  document.body.append(root);
  const handle = mountGitOpsHistory(root);
  await vi.advanceTimersByTimeAsync(0);

  const eventRows = (): NodeListOf<HTMLTableRowElement> =>
    root.querySelectorAll("section:last-of-type tbody tr");
  expect(eventRows()).toHaveLength(30);

  const toggle = root.querySelector<HTMLButtonElement>("section:last-of-type button");
  expect(toggle?.textContent).toBe(`Show up to ${String(AUDIT_EVENTS.maxAll)}`);
  toggle?.click();
  insertRowSpy.mockRestore();

  expect(eventRows()).toHaveLength(AUDIT_EVENTS.maxAll);
  expect(root.textContent).toContain(`capped at ${String(AUDIT_EVENTS.maxAll)}`);

  handle.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("clears pending search timers on visibility hide and leaves zero timers on dispose()", async () => {
  vi.useFakeTimers();
  let visibility: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });

  const baseTime = 1_700_000_000;
  const repos = [makeRepo(0, 1, baseTime), makeRepo(1, 1, baseTime)];
  const events = [makeEvent(0, 0, 0, baseTime), makeEvent(1, 1, 0, baseTime)];
  const fetchMock = vi
    .fn()
    .mockImplementation(() => Promise.resolve(Response.json(makeFeed(repos, events))));
  vi.stubGlobal("fetch", fetchMock);

  const root = document.createElement("div");
  document.body.append(root);
  const handle = mountGitOpsHistory(root);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchMock).toHaveBeenCalledTimes(1);

  const search = root.querySelector<HTMLInputElement>('input[type="search"]');
  if (search !== null) {
    search.value = "repo-1";
    search.dispatchEvent(new Event("input", { bubbles: true }));
  }
  // Hiding the tab cancels the pending search debounce timer.
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(200);
  expect(root.querySelectorAll("section:last-of-type tbody tr")).toHaveLength(2);

  // Restore visibility, arm search + SSE notify timers, then dispose().
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  handle.notify();
  if (search !== null) {
    search.value = "repo-0";
    search.dispatchEvent(new Event("input", { bubbles: true }));
  }
  expect(vi.getTimerCount()).toBeGreaterThan(0);

  handle.dispose();
  expect(vi.getTimerCount()).toBe(0);

  const callsAfterDispose = fetchMock.mock.calls.length;
  handle.notify();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetchMock).toHaveBeenCalledTimes(callsAfterDispose);
});
