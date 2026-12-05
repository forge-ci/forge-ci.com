// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";

import type { View } from "../../run-views/views";
import { Organizations, renderView, SnapshotView, StartError } from "./snapshot-view";

afterEach(cleanup);

const run = { id: 7, run_attempt: 2, status: "completed", conclusion: "success", name: "Build" };

function links(root: ParentNode): (string | null)[][] {
  return [...root.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);
}

test("breadcrumbs carry the run attempt from the run segment on", () => {
  const view: View = { kind: "run", path: ["forge-ci", "tests", "7"], run, jobs: [], seq: null };
  const { container } = render(<SnapshotView view={view} />);
  const nav = container.querySelector("nav");
  expect(nav?.textContent).toBe("Run explorer / forge-ci / tests / 7");
  expect(links(nav ?? container).map(([, url]) => url)).toEqual([
    "/v2",
    "/v2/forge-ci",
    "/v2/forge-ci/tests",
    "/v2/forge-ci/tests/7?attempt=2",
  ]);
  expect(container.querySelector("h1")?.textContent).toBe("Build · success");
  expect(container.querySelector("p")?.textContent).toBe("No jobs observed.");
});

test("a full page of runs links to the next one; unnamed runs are numbered", () => {
  const runs = Array.from({ length: 50 }, (_, index) => ({
    id: 100 - index,
    run_attempt: 1,
    status: "queued",
  }));
  const view: View = { kind: "repo", path: ["forge-ci", "tests"], runs, seq: null };
  const { container } = render(<SnapshotView view={view} />);
  expect(container.querySelectorAll("li")).toHaveLength(50);
  expect(container.querySelector("li")?.textContent).toBe("Run 100 · queued");
  expect(links(container).at(-1)).toEqual(["Next page", "/v2/forge-ci/tests?after=51"]);
});

test("only plain github.com URLs become links, and a step title can be replaced", () => {
  const job = {
    ...run,
    id: 8,
    run_id: 7,
    name: "Linux",
    html_url: "https://evil.example/job",
    run_url: "https://user:pw@github.com/forge-ci/tests/actions/runs/7",
    runner_id: 0,
  };
  const view: View = {
    kind: "job",
    path: ["forge-ci", "tests", "7", "8", "3"],
    run: { ...run, head_sha: "abc" },
    job,
    step: 3,
    seq: null,
  };
  const root = document.createElement("div");
  renderView(root, view);
  expect(root.querySelector("h1")?.textContent).toBe("Step 3");
  expect(root.querySelector("h2")).toBeNull();
  expect(
    links(root)
      .map(([label]) => label)
      .slice(6),
  ).toEqual(["GitHub commit"]);
  renderView(root, view, "Compile · success");
  expect(root.querySelector("h1")?.textContent).toBe("Compile · success");
});

test("the home page lists organizations and offers the operator console only when allowed", () => {
  const view = render(<Organizations orgs={["forge-ci", "a b"]} operator={false} />);
  expect(links(view.container)).toEqual([
    ["forge-ci", "/v2/forge-ci"],
    ["a b", "/v2/a%20b"],
  ]);
  view.rerender(<Organizations orgs={["forge-ci"]} operator />);
  expect(links(view.container).at(-1)).toEqual([
    "Fleet policy and routing overrides",
    "/v2/operator",
  ]);
});

test("a start error is announced and offers a retry", () => {
  const { container } = render(<StartError message="Access denied" retryUrl="/v2/x" />);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Access denied");
  expect(links(container)).toEqual([
    ["Retry", "/v2/x"],
    ["Run explorer home", "/v2"],
  ]);
});
