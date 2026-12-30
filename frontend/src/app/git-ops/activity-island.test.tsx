// @vitest-environment happy-dom
import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { validateJsonValue } from "../../api-validate";
import { JobsFeedSchema, type JobsFeed } from "../../git-ops/schemas";
import { createGroupDisclosureState } from "../../git-ops/state";
import { activeJobsFeed, finishedJobsFeed } from "../fixtures/git-ops";
import { createActivityIsland, type ActivityInput, type ActivityIsland } from "./activity-island";

let container: HTMLElement;
let island: ActivityIsland;
const state = createGroupDisclosureState("https://forge-ci.test/dashboard");
const onSetGroupMode = vi.fn();

function feedOf(fixture: unknown): JobsFeed {
  return validateJsonValue(fixture, JobsFeedSchema, "fixture");
}

function input(feed: JobsFeed | null, statusFilter = "active"): ActivityInput {
  return { feed, statusFilter, hasActiveQuery: false, onSetGroupMode };
}

function button(action: string): HTMLButtonElement {
  const found = container.querySelector(`button[data-ops-action="${action}"]`);
  if (!(found instanceof HTMLButtonElement)) throw new Error(`no ${action} button`);
  return found;
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  state.groupMode = "host";
  state.showQueue = false;
  state.opened.clear();
  state.collapsed.clear();
  onSetGroupMode.mockReset();
  island = createActivityIsland(container, state);
});

afterEach(() => {
  island.dispose();
  container.remove();
});

it("says it is syncing until the collector has reported, and when filters match nothing", () => {
  island.render(input(null));
  expect(container.textContent).toContain("Syncing latest snapshot");

  const empty = { ...feedOf(activeJobsFeed()), jobs: [] };
  island.render({ ...input(empty), hasActiveQuery: true });
  expect(container.textContent).toBe("No jobs match the current filters.");
});

it("previews three queued jobs and expands the queue in place", () => {
  island.render(input(feedOf(activeJobsFeed())));
  const queue = container.querySelector("section");
  expect(queue?.querySelector("h3")?.textContent).toBe("Queued (5)");
  expect(queue?.querySelectorAll("tbody tr")).toHaveLength(3);
  // Longest wait first.
  expect(queue?.querySelector("tbody tr")?.textContent).toContain("Cache janitor");

  const more = button("queue-toggle");
  expect(more.textContent).toBe("Show 2 more queued jobs");
  fireEvent.click(more);
  expect(state.showQueue).toBe(true);
  expect(queue?.querySelectorAll("tbody tr")).toHaveLength(5);
  expect(button("queue-toggle")).toBe(more);
  expect(more.textContent).toBe("Show first 3");
});

it("keeps focus on the grouping switch when the section under it is replaced", () => {
  const feed = feedOf(activeJobsFeed());
  island.render(input(feed));
  const byOrg = button("group-org");
  byOrg.focus();
  fireEvent.click(byOrg);
  expect(onSetGroupMode).toHaveBeenCalledWith("org");

  state.groupMode = "org";
  island.render(input(feed));
  expect(container.querySelectorAll("details[data-group-key]")).toHaveLength(2);
  expect(document.activeElement).toBe(button("group-org"));
  expect(button("group-org").getAttribute("aria-pressed")).toBe("true");
});

it("opens org groups from the toolbar and keeps their nodes across a new feed", () => {
  state.groupMode = "org";
  island.render(input(feedOf(activeJobsFeed())));
  const groups = [...container.querySelectorAll("details")];
  expect(groups.map((group) => group.open)).toEqual([false, false]);

  const toggleAll = button("toggle-all");
  expect(toggleAll.textContent).toBe("Expand all");
  fireEvent.click(toggleAll);
  expect(groups.map((group) => group.open)).toEqual([true, true]);
  expect(toggleAll.textContent).toBe("Collapse all");

  island.render(input(feedOf(activeJobsFeed())));
  expect([...container.querySelectorAll("details")]).toEqual(groups);
  expect(groups.map((group) => group.open)).toEqual([true, true]);
});

it("marks a running row as finished until the next feed arrives", () => {
  state.groupMode = "org";
  const feed = feedOf(activeJobsFeed());
  island.render(input(feed));
  const row = container.querySelector("tr[data-running-job]");
  const key = row?.getAttribute("data-running-job") ?? "";

  expect(island.markCompleted("forge-ci/unknown#9", "success")).toBe(false);
  expect(island.markCompleted(key, "timed_out")).toBe(true);
  expect(row?.querySelector('[role="status"]')?.textContent).toBe("Timed out");

  island.render(input(feed));
  expect(row?.querySelector('[role="status"]')?.textContent).toBe("Timed out");
  island.render(input(feedOf(activeJobsFeed())));
  expect(container.querySelector("tr[data-running-job]")).toBe(row);
  expect(row?.querySelector('[role="status"]')).toBeNull();
});

it("lists finished jobs newest first in one flat table", () => {
  island.render(input(feedOf(finishedJobsFeed()), "finished"));
  expect(container.querySelector("h3")?.textContent).toContain("Recently finished");
  const rows = [...container.querySelectorAll("tbody tr")].map((row) => row.textContent);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toContain("Linux x64");
  expect(rows[2]).toContain("Docker gate");
  expect(container.querySelector("details, section")).toBeNull();
});

it("links a job to the pull request that initiated it in both groupings", () => {
  const feed = feedOf(activeJobsFeed());
  for (const mode of ["host", "org"] as const) {
    state.groupMode = mode;
    island.render(input(feed));
    const link = container.querySelector('a[href="https://github.com/forge-ci/soldr/pull/4557"]');
    expect(link?.textContent).toBe("PR #4557");
  }
});
