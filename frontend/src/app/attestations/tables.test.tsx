// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { parseHosts } from "../../api";
import {
  type ActiveEntry,
  buildActiveEntries,
  evaluateHost,
  evaluateSystemHealth,
  type LatencyBaselineIndex,
  type MergedCompletedRow,
  mergeRecentCompleted,
} from "../../attestation-model";
import { attestationHosts, attestationStats } from "../fixtures/attestations";
import { FIXTURE_NOW } from "../fixtures/git-ops";
import { FilterBar } from "./filter-bar";
import { ActiveTable, CompletedTable, type RowState } from "./tables";
import {
  completedRowTone,
  filterOptions,
  type FilterState,
  matchesActive,
  matchesCompleted,
  outcomeBadge,
  outcomeLabel,
} from "./tables-model";

afterEach(cleanup);

interface Data {
  readonly active: ActiveEntry[];
  readonly completed: MergedCompletedRow[];
  readonly baselines: LatencyBaselineIndex;
}

function data(): Data {
  const evaluated = parseHosts(attestationHosts())
    .filter((status) => status.host.id !== "admin-droplet")
    .map((status) =>
      evaluateHost(
        {
          id: status.host.id,
          label: status.host.label,
          online: true,
          lastSeen: status.latest?.ts ?? null,
          attestation: status.latest?.attestation,
        },
        FIXTURE_NOW,
      ),
    );
  const stats = attestationStats();
  const active = buildActiveEntries(evaluated, FIXTURE_NOW);
  const completed = mergeRecentCompleted(stats, evaluated);
  const { baselines } = evaluateSystemHealth("ok", stats, evaluated, active, completed);
  return { active, completed, baselines };
}

const NO_FILTER: FilterState = { view: "all", repo: "", worker: "", action: "", query: "" };

function rows(overrides: Partial<RowState> = {}): RowState {
  return {
    expanded: new Set(),
    stderrOnly: new Set(),
    onToggleRow: vi.fn(),
    onStderrOnly: vi.fn(),
    ...overrides,
  };
}

test("view, facet and text filters narrow both tables", () => {
  const { active, completed, baselines } = data();
  const count = (filter: Partial<FilterState>): [number, number] => {
    const full = { ...NO_FILTER, ...filter };
    return [
      active.filter((entry) => matchesActive(entry, full, baselines)).length,
      completed.filter((row) => matchesCompleted(row, full, baselines)).length,
    ];
  };
  expect(count({})).toEqual([2, 6]);
  expect(count({ view: "active" })).toEqual([2, 0]);
  expect(count({ view: "completed" })).toEqual([0, 6]);
  expect(count({ view: "failed" })).toEqual([0, 2]);
  expect(count({ view: "slow" })).toEqual([1, 1]);
  expect(count({ repo: "forge-ci/bosn" })).toEqual([1, 2]);
  expect(count({ worker: "dell-jw22zc3" })).toEqual([0, 3]);
  expect(count({ action: "cargo-check", query: "feat/cache" })).toEqual([1, 0]);
  expect(filterOptions(active, completed)).toEqual({
    repos: ["forge-ci/bosn", "forge-ci/soldr"],
    workers: ["dell-fsx3mn2", "dell-jw22zc3"],
    actions: ["cargo-check", "cargo-clippy"],
  });
});

test("outcomes are worded per kind, and only faults tint a row red", () => {
  const { completed } = data();
  const byExit = (exit: number): MergedCompletedRow => {
    const row = completed.find((candidate) => candidate.exitCode === exit);
    if (row === undefined) throw new Error(`no row with exit ${String(exit)}`);
    return row;
  };
  expect(outcomeBadge(byExit(0))).toEqual({ tone: "pass", label: "● Passed" });
  expect(outcomeBadge(byExit(101)).label).toBe("▲ Exit 101");
  expect(outcomeLabel(byExit(101))).toBe("Command failed (exit 101)");
  expect(outcomeBadge(byExit(70)).label).toBe("✕ Worker fault (70)");
  expect(completedRowTone(byExit(70), false)).toBe("fail");
  expect(completedRowTone(byExit(101), false)).toBeNull();
  expect(completedRowTone(byExit(0), true)).toBe("slow");
});

test("a row toggles its inspector, which lists attributes, stages and output", () => {
  const { active, baselines } = data();
  const first = active.find((entry) => entry.request.crate === "soldr-cli");
  if (first === undefined) throw new Error("no active entry");
  const closed = rows();
  const props = { all: active, filtered: active, workers: 2, reporting: 2, baselines };
  const view = render(<ActiveTable {...props} rows={closed} />);
  expect(view.container.querySelector("h3")?.textContent).toBe("Active attestations (2)");
  const toggle = view.container.querySelector(
    `[data-attest-row="active:${first.key}"] button[data-attest="inspect"]`,
  );
  if (toggle === null) throw new Error("no toggle");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(closed.onToggleRow).toHaveBeenCalledWith(`active:${first.key}`);

  const open = rows({ expanded: new Set([`active:${first.key}`]) });
  view.rerender(<ActiveTable {...props} rows={open} />);
  const inspector = view.container.querySelector(
    "[data-attest='detail-row'] [data-attest='inspector']",
  );
  expect(inspector?.querySelectorAll("[data-attest='attr']")).toHaveLength(12);
  expect(inspector?.querySelector("[data-attest='stepper'] [data-step='active']")).not.toBeNull();
  expect(inspector?.querySelectorAll("[data-stream]").length).toBeGreaterThan(0);
  const stderr = [...(inspector?.querySelectorAll("[data-attest='output'] button") ?? [])][1];
  if (stderr === undefined) throw new Error("no stderr button");
  fireEvent.click(stderr);
  expect(open.onStderrOnly).toHaveBeenCalledWith(`active:${first.key}`, true);
});

test("the completed table explains why it is empty", () => {
  const { baselines } = data();
  const base = { all: [], filtered: [], totalWindow: 0, baselines, selectedKey: null };
  const text = (statsKind: "loading" | "ok" | "error"): string | null | undefined => {
    cleanup();
    return render(
      <CompletedTable {...base} statsKind={statsKind} rows={rows()} />,
    ).container.querySelector("p[role=status]")?.textContent;
  };
  expect(text("loading")).toBe("Loading 24-hour attestation statistics…");
  expect(text("error")).toBe("Attestation statistics are unavailable from Signal.");
  expect(text("ok")).toBe("No completed attestations in this 24-hour period.");
});

test("the filter bar keeps a stale selection listed and clears the search box", () => {
  const options = { repos: ["forge-ci/soldr"], workers: [], actions: [] };
  const handlers = { onFacet: vi.fn(), onSearch: vi.fn(), onClear: vi.fn() };
  const filter = { ...NO_FILTER, repo: "forge-ci/gone" };
  const view = render(
    <FilterBar filter={filter} options={options} clearRevision={0} {...handlers} />,
  );
  const [, repo] = [...view.container.querySelectorAll("select")];
  expect([...(repo?.options ?? [])].map((option) => option.value)).toEqual([
    "",
    "forge-ci/soldr",
    "forge-ci/gone",
  ]);
  const search = view.container.querySelector("input");
  if (search === null) throw new Error("no search box");
  fireEvent.input(search, { target: { value: "bosn" } });
  expect(handlers.onSearch).toHaveBeenCalledWith("bosn");
  expect(view.container.querySelector("button")?.disabled).toBe(false);

  view.rerender(<FilterBar filter={NO_FILTER} options={options} clearRevision={1} {...handlers} />);
  expect(search.value).toBe("");
  expect(view.container.querySelector("button")?.disabled).toBe(true);
});
