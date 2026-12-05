// @vitest-environment happy-dom
import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { validateJsonValue } from "../../api-validate";
import { JobsFeedSchema, type JobsFeed } from "../../git-ops/schemas";
import { activeJobsFeed, degradedJobsFeed } from "../fixtures/git-ops";
import { createSummaryIslands, type SummaryIslands } from "./summary-islands";

let cards: HTMLElement;
let status: HTMLElement;
let islands: SummaryIslands;

function feedOf(fixture: unknown): JobsFeed {
  return validateJsonValue(fixture, JobsFeedSchema, "fixture");
}

function card(id: string): HTMLButtonElement {
  const found = cards.querySelector(`button[data-kpi-id="${id}"]`);
  if (!(found instanceof HTMLButtonElement)) throw new Error(`no ${id} card`);
  return found;
}

beforeEach(() => {
  cards = document.createElement("div");
  status = document.createElement("div");
  document.body.append(status, cards);
  islands = createSummaryIslands(cards, status);
});

afterEach(() => {
  islands.dispose();
  cards.remove();
  status.remove();
});

it("renders seven cards and reports the action of the one clicked", () => {
  const onAction = vi.fn();
  islands.kpi.render({
    feed: feedOf(activeJobsFeed()),
    activeStatus: "active",
    quickSlots: null,
    onAction,
  });
  expect(cards.querySelectorAll("button")).toHaveLength(7);
  expect(card("running").querySelector("strong")?.textContent).toBe("6");
  expect(card("queued").querySelector("small")?.textContent).toBe("Oldest 6m");
  expect(card("running").getAttribute("aria-pressed")).toBe("false");
  // Cards that do not filter by status are not toggle buttons.
  expect(card("slots_busy").hasAttribute("aria-pressed")).toBe(false);

  fireEvent.click(card("failed"));
  expect(onAction).toHaveBeenLastCalledWith({ kind: "toggle_status", status: "failed" });
  fireEvent.click(card("slots_busy"));
  expect(onAction).toHaveBeenLastCalledWith({ kind: "open_fleet" });
  fireEvent.click(card("queue_wait"));
  expect(onAction).toHaveBeenLastCalledWith({ kind: "focus_queue" });
});

it("updates cards in place and shows the pressed card before the next feed", () => {
  const onAction = vi.fn();
  const props = { activeStatus: "active", quickSlots: null, onAction };
  islands.kpi.render({ ...props, feed: feedOf(activeJobsFeed()) });
  const failed = card("failed");
  expect(failed.querySelector("strong")?.textContent).toBe("0");

  islands.kpi.setActiveStatus("failed");
  expect(failed.getAttribute("aria-pressed")).toBe("true");

  islands.kpi.render({ ...props, activeStatus: "failed", feed: feedOf(degradedJobsFeed()) });
  expect(card("failed")).toBe(failed);
  expect(failed.querySelector("strong")?.textContent).toBe("3");
  expect(failed.querySelector("small")?.textContent).toBe("7.5% of 40 · 1h");
});

it("shows dashes instead of counts until the collector has reported", () => {
  const feed = { ...feedOf(activeJobsFeed()), observed_at: null };
  islands.kpi.render({ feed, activeStatus: "active", quickSlots: null, onAction: vi.fn() });
  expect(card("running").querySelector("strong")?.textContent).toBe("—");
  expect(card("slots_busy").textContent).toContain("20/48");
});

it("hides the status area for a healthy feed and shows loading and error messages", () => {
  islands.status.render({ kind: "loading" });
  expect(status.hidden).toBe(false);
  expect(status.textContent).toBe("Loading GitHub Actions jobs…");

  islands.status.render({ kind: "feed", feed: feedOf(activeJobsFeed()), onFilterRepo: vi.fn() });
  expect(status.hidden).toBe(true);
  expect(status.textContent).toBe("");

  islands.status.render({ kind: "error", message: "Jobs could not be loaded. Retrying…" });
  expect(status.hidden).toBe(false);
  expect(status.querySelector('[role="status"]')?.textContent).toBe(
    "Jobs could not be loaded. Retrying…",
  );
});

it("lists stale repositories as filter buttons and keeps the list open across feeds", () => {
  const onFilterRepo = vi.fn();
  islands.status.render({ kind: "feed", feed: feedOf(degradedJobsFeed()), onFilterRepo });
  expect(status.textContent).toContain("2 of 3 repositories have stale or incomplete data.");
  expect(status.textContent).toContain("Collector data is stale. Showing the last snapshot.");
  const details = status.querySelector("details");
  if (details === null) throw new Error("no details");
  details.open = true;
  const chips = [...status.querySelectorAll("button")];
  expect(chips.map((chip) => chip.textContent)).toEqual(["forge-ci/soldr", "talos-hq/clud"]);

  const second = chips[1];
  if (second === undefined) throw new Error("no chip");
  fireEvent.click(second);
  expect(onFilterRepo).toHaveBeenCalledWith("talos-hq/clud");

  islands.status.render({ kind: "feed", feed: feedOf(degradedJobsFeed()), onFilterRepo });
  expect(status.querySelector("details")).toBe(details);
  expect(details.open).toBe(true);
});
