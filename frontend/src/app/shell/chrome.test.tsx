// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { ChartHead, type NetHeadHandlers } from "./chart-head";
import { CpuDrawerHead, Header, WindowControl } from "./chrome";

afterEach(cleanup);

test("the header reports freshness, connection and pause state, and offers a reload when one is due", () => {
  const onTogglePause = vi.fn();
  const onReload = vi.fn();
  const base = { freshness: "Updated 3s ago", onTogglePause, onReload };
  const view = render(<Header {...base} updateAvailable={false} paused={false} connected />);
  expect(view.container.querySelector("[data-ui=freshness]")?.textContent).toBe("Updated 3s ago");
  expect(view.container.querySelector("[data-ui=connection]")?.getAttribute("data-status")).toBe(
    "live",
  );
  expect(view.container.querySelector("[data-ui=connection]")?.textContent).toBe("●Streaming");
  const reload = view.container.querySelector<HTMLButtonElement>("[data-ui=reload]");
  expect(reload?.hidden).toBe(true);
  const pause = view.getByRole("button", { name: "Pause updates" });
  expect(pause.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(pause);
  expect(onTogglePause).toHaveBeenCalledOnce();

  view.rerender(<Header {...base} updateAvailable paused connected={false} />);
  expect(view.getByRole("button", { name: "Resume updates" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(view.container.querySelector("[data-ui=connection]")?.textContent).toBe("▲Reconnecting…");
  expect(reload?.hidden).toBe(false);
  if (reload !== null) fireEvent.click(reload);
  expect(onReload).toHaveBeenCalledOnce();
  expect(view.container.querySelector("form")?.getAttribute("action")).toBe("/logout");
});

test("the window control marks the selected window and reports a new choice", () => {
  const onSelect = vi.fn();
  const windows = [
    { label: "5 min", seconds: 300 },
    { label: "15 min", seconds: 900 },
  ];
  const view = render(<WindowControl windows={windows} seconds={900} onSelect={onSelect} />);
  expect(view.getByRole("button", { name: "15 min" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(view.getByRole("button", { name: "5 min" }));
  expect(onSelect).toHaveBeenCalledWith(300);
});

const LEGEND = [
  { label: "dell-jw22zc3", colorVar: "--series-1", hostId: "dell-jw22zc3" },
  { label: "dell-fsx3mn2", colorVar: "--series-2", hostId: "dell-fsx3mn2" },
];

test("a plain chart head is a title and a legend", () => {
  const view = render(<ChartHead title="Memory in use" legend={LEGEND} />);
  expect(view.container.querySelector("h2")?.textContent).toBe("Memory in use");
  expect(view.container.querySelectorAll("[data-ui=legend] li")).toHaveLength(2);
  expect(view.container.querySelector("button")).toBeNull();
  expect(view.container.querySelector("[data-net='legend-host']")).toBeNull();
});

test("a CPU chart head toggles the timing drawer; the drawer head closes it", () => {
  const onToggle = vi.fn();
  const toggle = { open: false, drawerId: "cpu-timing-drawer", onToggle };
  const view = render(<ChartHead title="CPU busy time" legend={LEGEND} cpuTiming={toggle} />);
  const button = view.getByRole("button", { name: "Timing details ▾" });
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(button.getAttribute("aria-controls")).toBe("cpu-timing-drawer");
  fireEvent.click(button);
  expect(onToggle).toHaveBeenCalledOnce();
  view.rerender(
    <ChartHead title="CPU busy time" legend={LEGEND} cpuTiming={{ ...toggle, open: true }} />,
  );
  expect(view.getByRole("button", { name: "Hide timing ▴" }).getAttribute("aria-expanded")).toBe(
    "true",
  );

  const onClose = vi.fn();
  const drawer = render(<CpuDrawerHead onClose={onClose} />);
  fireEvent.click(drawer.getByRole("button", { name: "Hide CPU timing" }));
  expect(onClose).toHaveBeenCalledOnce();
});

test("the network chart head has the downloads trigger and hoverable legend hosts", () => {
  const handlers: NetHeadHandlers = {
    onGroupEnter: vi.fn(),
    onGroupLeave: vi.fn(),
    onTriggerClick: vi.fn(),
    onTriggerFocus: vi.fn(),
    onTriggerBlur: vi.fn(),
    onLegendEnter: vi.fn(),
    onLegendLeave: vi.fn(),
  };
  const net = { label: "Top 3 (6)", active: true, expanded: false, handlers };
  const view = render(<ChartHead title="Network throughput" legend={LEGEND} net={net} />);
  const trigger = view.getByRole("button", { name: "Top 3 (6) network downloads" });
  expect(trigger.dataset["active"]).toBe("");
  expect(trigger.getAttribute("popovertarget")).toBe("net-downloads-popover");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(trigger);
  expect(handlers.onTriggerClick).toHaveBeenCalledOnce();

  const hosts = view.container.querySelectorAll("[data-ui=legend] li[data-net='legend-host']");
  expect(hosts).toHaveLength(2);
  const second = hosts[1];
  if (second === undefined) throw new Error("no legend host");
  fireEvent.pointerEnter(second, { pointerType: "mouse" });
  expect(handlers.onLegendEnter).toHaveBeenCalledWith("dell-fsx3mn2", second, "mouse");
  fireEvent.pointerLeave(second);
  expect(handlers.onLegendLeave).toHaveBeenCalledOnce();
});
