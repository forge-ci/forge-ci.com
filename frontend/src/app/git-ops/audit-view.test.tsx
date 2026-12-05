// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { validateJsonValue } from "../../api-validate";
import { GitOpsFeedSchema, type GitOpsHistoryFeed } from "../../git-ops/schemas";
import { auditFeed } from "../fixtures/audit";
import { FIXTURE_NOW } from "../fixtures/git-ops";
import { repositoryMetrics, resolveRunnerEvents } from "./audit-model";
import { AuditView, type AuditViewProps } from "./audit-view";

afterEach(cleanup);

function propsFor(
  feed: GitOpsHistoryFeed | null,
  patch: Partial<AuditViewProps> = {},
): AuditViewProps {
  return {
    feed,
    nowS: FIXTURE_NOW,
    events:
      feed === null
        ? []
        : resolveRunnerEvents(feed.runner_events, feed.actions?.repositories ?? []),
    term: "",
    showAllEvents: false,
    alert: null,
    onSearch: vi.fn(),
    onToggleAllEvents: vi.fn(),
    onRetry: vi.fn(),
    ...patch,
  };
}

function feedOf(eventCount?: number): GitOpsHistoryFeed {
  return validateJsonValue(auditFeed(eventCount), GitOpsFeedSchema, "fixture");
}

it("summarizes each repository over the last day", () => {
  const repos = feedOf().actions?.repositories ?? [];
  expect(repos.map((repo) => repositoryMetrics(repo, FIXTURE_NOW))).toEqual([
    {
      name: "forge-ci/soldr",
      running: 2,
      waiting: 1,
      dell: 1,
      completed: 3,
      failed: 1,
      p95Runtime: "30m",
      coverage: "current",
    },
    {
      name: "talos-hq/clud",
      running: 0,
      waiting: 0,
      dell: 0,
      completed: 2,
      failed: 1,
      p95Runtime: "10m",
      coverage: "partial",
    },
    {
      name: "forge-ci/forge-ci.com",
      running: 0,
      waiting: 0,
      dell: 0,
      completed: 0,
      failed: 0,
      p95Runtime: "—",
      coverage: "stale",
    },
  ]);
});

it("shows a loading line, then metrics, the latest 30 events and a way to see the rest", () => {
  const view = render(<AuditView {...propsFor(null)} />);
  expect(screen.getByRole("status").textContent).toBe("Loading GitOps history…");
  expect(view.container.querySelector("section")).toBeNull();

  const props = propsFor(feedOf());
  view.rerender(<AuditView {...props} />);
  const [repositories, events] = [...view.container.querySelectorAll("section")];
  if (repositories === undefined || events === undefined) throw new Error("missing sections");
  expect(within(repositories).getAllByRole("row")).toHaveLength(4);
  expect(
    within(repositories).getByRole("link", { name: "GitHub Actions for forge-ci/soldr" }),
  ).toBeTruthy();
  expect(within(events).getAllByRole("row")).toHaveLength(31);
  expect(events.textContent).toContain("Showing latest 30 of 34 events");

  fireEvent.click(within(events).getByRole("button", { name: "Show all 34" }));
  expect(props.onToggleAllEvents).toHaveBeenCalledOnce();
  view.rerender(<AuditView {...props} showAllEvents />);
  expect(within(events).getAllByRole("row")).toHaveLength(35);
  expect(within(events).getByRole("button", { name: "Show latest 30" })).toBeTruthy();
});

it("filters repositories and events by the search text, ignoring case and outer spaces", () => {
  const props = propsFor(feedOf(), { term: "  TALOS " });
  const view = render(<AuditView {...props} />);
  const [repositories, events] = [...view.container.querySelectorAll("section")];
  if (repositories === undefined || events === undefined) throw new Error("missing sections");
  expect(within(repositories).getAllByRole("row")).toHaveLength(2);
  expect(within(events).getAllByRole("row")).toHaveLength(10);
  expect(within(events).queryByRole("button")).toBeNull();

  fireEvent.input(screen.getByRole("searchbox"), { target: { value: "soldr" } });
  expect(props.onSearch).toHaveBeenLastCalledWith("soldr");

  view.rerender(<AuditView {...props} term="no-such-thing" />);
  expect(repositories.textContent).toContain("No repositories match the current filter.");
  expect(events.textContent).toContain("No runner events match the current filter.");
});

it("keeps the last snapshot under a retry banner when a refresh fails", () => {
  const props = propsFor(feedOf(), {
    alert: "GitOps history could not be refreshed. Showing the last known snapshot.",
  });
  const view = render(<AuditView {...props} />);
  expect(screen.getByRole("alert").textContent).toContain("could not be refreshed");
  expect(view.container.querySelectorAll("section")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(props.onRetry).toHaveBeenCalledOnce();

  view.rerender(
    <AuditView {...propsFor(null, { alert: "GitOps history could not be loaded." })} />,
  );
  expect(screen.getByRole("status").textContent).toBe("");
});
