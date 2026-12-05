// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { SyncPill } from "../git-ops/shell";
import { type DashboardTab, mountTabs } from "./tabs";

afterEach(cleanup);

function panels(): DashboardTab[] {
  return [
    { id: "one", label: "One", panel: document.createElement("div"), timeWindow: true },
    { id: "two", label: "Two", panel: document.createElement("div") },
    { id: "three", label: "Three", panel: document.createElement("div") },
  ];
}

function tabButtons(nav: HTMLElement): HTMLButtonElement[] {
  return [...nav.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
}

test("selecting a tab shows its panel, moves the roving tabindex and hides the window control", () => {
  const tabs = panels();
  const controls = document.createElement("div");
  const onSelect = vi.fn();
  const ctrl = mountTabs(tabs, controls, { onSelect });
  document.body.append(ctrl.element);
  const [one, two] = tabButtons(ctrl.element);
  expect(one?.getAttribute("aria-selected")).toBe("true");
  expect(one?.getAttribute("aria-controls")).toBe("panel-one");
  expect(tabs[0]?.panel.getAttribute("aria-labelledby")).toBe("tab-one");
  expect(tabs.map((tab) => tab.panel.hidden)).toEqual([false, true, true]);
  expect(controls.hidden).toBe(false);

  two?.click();
  expect(onSelect).toHaveBeenCalledWith("two", "forward");
  expect(tabs.map((tab) => tab.panel.hidden)).toEqual([true, false, true]);
  expect(tabButtons(ctrl.element).map((button) => button.tabIndex)).toEqual([-1, 0, -1]);
  expect(controls.hidden).toBe(true);
  expect(tabs[1]?.panel.classList.contains("panel-enter-forward")).toBe(true);
  ctrl.dispose();
  ctrl.element.remove();
});

test("arrow keys wrap around and move focus; Home and End jump to the ends", () => {
  const ctrl = mountTabs(panels(), document.createElement("div"));
  document.body.append(ctrl.element);
  const press = (key: string): void => {
    const active = document.activeElement;
    if (active !== null) fireEvent.keyDown(active, { key });
  };
  tabButtons(ctrl.element)[0]?.focus();
  press("ArrowLeft");
  expect(ctrl.activeId()).toBe("three");
  expect(document.activeElement?.id).toBe("tab-three");
  press("ArrowRight");
  expect(ctrl.activeId()).toBe("one");
  press("End");
  expect(ctrl.activeId()).toBe("three");
  press("Home");
  expect(document.activeElement?.id).toBe("tab-one");
  ctrl.dispose();
  ctrl.element.remove();
});

test("selectById is silent by default, and setTab relabels without losing the selection", () => {
  const onSelect = vi.fn();
  const trailing = vi.fn((activeId: string) => <span data-active={activeId} />);
  const ctrl = mountTabs(panels(), document.createElement("div"), {
    initialId: "two",
    ariaLabel: "Views",
    className: "extra",
    trailing,
    onSelect,
  });
  expect(ctrl.element.className).toBe("dashboard-nav extra");
  expect(ctrl.element.querySelector('[role="tablist"]')?.getAttribute("aria-label")).toBe("Views");
  ctrl.selectById("three");
  expect(onSelect).not.toHaveBeenCalled();
  expect(ctrl.element.querySelector("[data-active]")?.getAttribute("data-active")).toBe("three");
  ctrl.setTab("one", { label: "One · 4 active", title: "4 active jobs" });
  const [one, , three] = tabButtons(ctrl.element);
  expect(one?.textContent).toBe("One · 4 active");
  expect(one?.title).toBe("4 active jobs");
  expect(three?.getAttribute("aria-selected")).toBe("true");
  ctrl.dispose();
});

test("the sync pill reports the age of the last GitHub sync and warns as it goes stale", () => {
  const pill = (observedAt: number | null): HTMLElement | null =>
    render(
      <SyncPill times={{ now: 1000, observed_at: observedAt }} hidden={false} />,
    ).container.querySelector("span");
  expect(pill(992)?.textContent).toBe("●GitHub sync 8s ago");
  expect(pill(992)?.className).toMatch(/ops-sync-fresh|opsSyncFresh/);
  expect(pill(800)?.className).toMatch(/ops-sync-warn|opsSyncWarn/);
  expect(pill(100)?.textContent).toContain("▲");
  expect(pill(null)?.textContent).toBe("○GitHub sync: syncing…");
  const empty = render(<SyncPill times={null} hidden />).container.querySelector("span");
  expect(empty?.hidden).toBe(true);
  expect(empty?.textContent).toBe("");
});
