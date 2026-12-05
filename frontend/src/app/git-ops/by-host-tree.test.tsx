// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { buildHostGroupSummaryView, buildHostOrgSubgroups } from "../../git-ops-view";
import { JobsFeedSchema } from "../../git-ops/schemas";
import { validateJsonValue } from "../../api-validate";
import { byHostJobsFeed, FIXTURE_NOW } from "../fixtures/git-ops";
import { createByHostIsland } from "./by-host-island";
import { ByHostTree } from "./by-host-tree";
import type { HostGroupModel, TreeDisclosure } from "./model";

afterEach(cleanup);

const HOST = "dell-fsx3mn2";

function hostModels(dropJob?: number): HostGroupModel[] {
  const feed = validateJsonValue(byHostJobsFeed(), JobsFeedSchema, "fixture");
  const lanes = feed.hosts ?? [];
  const jobs = feed.jobs.filter((job) => job.host === HOST && job.id !== dropJob);
  return [
    {
      host: HOST,
      contentId: `gitops-host-${HOST}`,
      summary: buildHostGroupSummaryView(HOST, jobs.length, lanes),
      filtered: false,
      orgs: buildHostOrgSubgroups(HOST, jobs, lanes, FIXTURE_NOW),
    },
  ];
}

/** A disclosure backed by a set of open keys, like the legacy Git Ops state. */
function openSet(initial: readonly string[]): TreeDisclosure & { readonly open: Set<string> } {
  const open = new Set(initial);
  const set = (key: string, next: boolean): void => {
    if (next) open.add(key);
    else open.delete(key);
  };
  return {
    open,
    isHostOpen: (host) => open.has(host),
    setHostOpen: vi.fn(set),
    isScopeOpen: (host, scope) => open.has(`${host}/${scope}`),
    setScopeOpen: vi.fn((host: string, scope: string, next: boolean) => {
      set(`${host}/${scope}`, next);
    }),
  };
}

const NONE: ReadonlyMap<string, string> = new Map();

it("renders host, org, repo and job levels with whole-row toggles that own aria-expanded", () => {
  const disclosure = openSet([HOST]);
  const { container } = render(
    <ByHostTree hosts={hostModels()} disclosure={disclosure} completed={NONE} />,
  );

  const host = screen.getByRole("button", { name: /dell-fsx3mn2/ });
  expect(host.getAttribute("aria-expanded")).toBe("true");
  expect(host.getAttribute("data-group-key")).toBe(`host:${HOST}`);
  const content = container.querySelector(`#${CSS.escape(`gitops-host-${HOST}`)}`);
  expect(host.getAttribute("aria-controls")).toBe(content?.id);
  expect(content?.hasAttribute("hidden")).toBe(false);

  const orgRows = container.querySelectorAll("tr[data-host-org]");
  expect([...orgRows].map((row) => row.getAttribute("data-host-org"))).toEqual([
    "forge-ci",
    "talos-hq",
  ]);
  const org = orgRows[0]?.querySelector("button");
  expect(org?.getAttribute("data-ops-action")).toBe("org-subgroup-toggle");
  expect(org?.getAttribute("aria-expanded")).toBe("false");
  expect(org?.textContent).toContain("3 running");
  expect(org?.textContent).toContain("14/24 slots");
  // The toggle is the only child of a cell that spans the row.
  expect(org?.parentElement?.getAttribute("colspan")).toBe("5");
  expect(org?.className).toContain("w-full");

  const repoRows = container.querySelectorAll("tr[data-host-repo]");
  const jobRows = container.querySelectorAll("tr[data-parent-repo]");
  expect(repoRows).toHaveLength(3);
  expect(jobRows).toHaveLength(4);
  for (const row of [...repoRows, ...jobRows]) expect(row.hasAttribute("hidden")).toBe(true);

  // Every id a toggle controls exists.
  for (const toggle of container.querySelectorAll("tbody button[aria-controls]")) {
    for (const id of (toggle.getAttribute("aria-controls") ?? "").split(" ")) {
      expect(container.querySelector(`#${CSS.escape(id)}`), id).not.toBeNull();
    }
  }
});

it("indents each level one step deeper than its parent", () => {
  const disclosure = openSet([HOST]);
  const { container } = render(
    <ByHostTree hosts={hostModels()} disclosure={disclosure} completed={NONE} />,
  );
  const org = container.querySelector('[data-ops-action="org-subgroup-toggle"]');
  const repo = container.querySelector('[data-ops-action="repo-subgroup-toggle"]');
  const jobCell = container.querySelector('tr[data-parent-repo] > td[data-col="job"]');
  expect(org?.className).toContain("tree-inset-1");
  expect(repo?.className).toContain("tree-inset-2");
  expect(jobCell?.className).toContain("tree-inset-3");
  // As a card on narrow screens the row carries the inset instead of its first cell.
  expect(jobCell?.className).toContain("cards:ps-0");
  expect(jobCell?.parentElement?.className).toContain("cards:tree-inset-3");
});

it("opens org then repo scopes, reports each toggle and keeps collapsed rows in the DOM", () => {
  const disclosure = openSet([HOST]);
  const { container } = render(
    <ByHostTree hosts={hostModels()} disclosure={disclosure} completed={NONE} />,
  );
  const org = container.querySelector<HTMLElement>('[data-ops-action="org-subgroup-toggle"]');
  const repo = container.querySelector<HTMLElement>('[data-ops-action="repo-subgroup-toggle"]');
  const job = container.querySelector("tr[data-parent-repo]");
  if (org === null || repo === null || job === null) throw new Error("tree did not render");

  fireEvent.click(org);
  expect(disclosure.setScopeOpen).toHaveBeenLastCalledWith(HOST, "forge-ci", true);
  expect(org.getAttribute("aria-expanded")).toBe("true");
  expect(repo.closest("tr")?.hasAttribute("hidden")).toBe(false);
  expect(job.hasAttribute("hidden")).toBe(true);

  fireEvent.click(repo);
  expect(disclosure.setScopeOpen).toHaveBeenLastCalledWith(HOST, "forge-ci/soldr", true);
  expect(job.hasAttribute("hidden")).toBe(false);

  // Closing the org hides the repo header and its jobs but remembers the repo was open.
  fireEvent.click(org);
  expect(repo.closest("tr")?.hasAttribute("hidden")).toBe(true);
  expect(job.hasAttribute("hidden")).toBe(true);
  expect(repo.getAttribute("aria-expanded")).toBe("true");

  fireEvent.click(screen.getByRole("button", { name: /dell-fsx3mn2/ }));
  expect(disclosure.setHostOpen).toHaveBeenLastCalledWith(HOST, false);
  expect(container.querySelector(".ops-scroll")?.hasAttribute("hidden")).toBe(true);
});

it("keeps row and toggle nodes when a job leaves, and shows finished rows as completed", () => {
  const disclosure = openSet([HOST, `${HOST}/forge-ci`, `${HOST}/forge-ci/soldr`]);
  const island = createByHostIsland();
  document.body.append(island.section);
  island.section.append(island.element);
  const feed = {};
  island.render(hostModels(), disclosure, feed);

  const rowOf = (name: string): Element | undefined =>
    [...island.element.querySelectorAll("tr[data-running-job]")].find((row) =>
      row.textContent.includes(name),
    );
  const clippy = rowOf("Clippy");
  const orgToggle = island.element.querySelector('[data-ops-action="org-subgroup-toggle"]');
  expect(clippy?.getAttribute("data-running-job")).toBe("forge-ci/soldr#2");

  expect(island.markCompleted("forge-ci/unknown#9", "success")).toBe(false);
  expect(island.markCompleted("forge-ci/soldr#1", "success")).toBe(true);
  expect(island.markCompleted("forge-ci/soldr#2", "timed_out")).toBe(true);
  const linux = rowOf("Linux x64");
  expect(linux?.querySelector('[role="status"]')?.textContent).toBe("Completed");
  expect(rowOf("Clippy")?.querySelector('[role="status"]')?.textContent).toBe("Timed out");
  expect(rowOf("Clippy")).toBe(clippy);

  // Re-rendering the same feed keeps the marks; the next feed drops them.
  island.render(hostModels(), disclosure, feed);
  expect(linux?.querySelector('[role="status"]')?.textContent).toBe("Completed");
  island.render(hostModels(1), disclosure, {});
  expect(rowOf("Linux x64")).toBeUndefined();
  expect(rowOf("Clippy")).toBe(clippy);
  expect(clippy?.querySelector('[role="status"]')).toBeNull();
  expect(island.element.querySelector('[data-ops-action="org-subgroup-toggle"]')).toBe(orgToggle);

  island.dispose();
  island.section.remove();
});
