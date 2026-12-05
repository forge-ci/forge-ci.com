// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { type HostInfo, parseHistory, parseHosts } from "../../api";
import { type NetworkDownloadsSummary, summarizeNetworkDownloads } from "../../net-downloads";
import { FIXTURE_NOW } from "../fixtures/git-ops";
import { netDownloadHistory, netDownloadStatuses } from "../fixtures/net-downloads";
import { Dialog, type DialogProps } from "./dialog";
import { HoverCard } from "./hover-card";

afterEach(cleanup);

const hosts: HostInfo[] = parseHosts(netDownloadStatuses()).map((status) => status.host);
const samples = parseHistory(netDownloadHistory()).hosts;

function summary(hostId?: string): NetworkDownloadsSummary {
  return summarizeNetworkDownloads(hosts, samples, FIXTURE_NOW, 900, hostId);
}

function texts(root: ParentNode, selector: string): (string | null)[] {
  return [...root.querySelectorAll(selector)].map((node) => node.textContent);
}

test("the fleet hover card ranks the top three downloads and counts the rest", () => {
  const view = render(
    <HoverCard summary={summary()} windowLabel="15 min" scopedHost={undefined} />,
  );
  expect(view.container.querySelector("[data-net='hover-title']")?.textContent).toBe(
    "Top 3 downloads",
  );
  expect(view.container.querySelector("[data-net='hover-scope']")?.textContent).toBe("Live · now");
  expect(texts(view.container, "[data-net='dl-name']")).toEqual([
    "crates.io",
    "archive.ubuntu.com",
    "github.com/forge-ci/soldr",
  ]);
  expect(texts(view.container, "[data-net='dl-value']")[0]).toBe("24.6 MB/s");
  // crates.io is downloaded by both hosts: two dots and two bar segments.
  const first = view.container.querySelector("[data-net='dl-item']");
  expect(first?.querySelectorAll("[data-net='host-dots'] [data-net='host-dot']")).toHaveLength(2);
  expect(first?.querySelectorAll("[data-net='dl-bar-seg']")).toHaveLength(2);
  expect(view.container.querySelector("[data-net='hover-foot']")?.textContent).toBe(
    "+3 more · Click for full breakdown",
  );
});

test("a host's hover card names the host and drops the per-row host dots", () => {
  const view = render(
    <HoverCard
      summary={summary("dell-fsx3mn2")}
      windowLabel="15 min"
      scopedHost={{ label: "dell-fsx3mn2", colorVar: "--series-2" }}
    />,
  );
  expect(view.container.querySelector("[data-net='hover-host']")?.textContent).toBe("dell-fsx3mn2");
  expect(view.container.querySelector("[data-net='hover-title']")?.textContent).toBe("Top 3");
  expect(view.container.querySelector("[data-net='host-dots']")).toBeNull();
  expect(view.container.querySelector("[data-net='hover-foot']")?.textContent).toBe(
    "Click to pin & inspect breakdown",
  );
});

test("the hover card explains missing telemetry", () => {
  const view = render(
    <HoverCard
      summary={summary("admin-droplet")}
      windowLabel="15 min"
      scopedHost={{ label: "Admin droplet", colorVar: "--series-3" }}
    />,
  );
  expect(view.container.querySelector("[data-net='hover-scope']")?.textContent).toBe(
    "No telemetry",
  );
  expect(view.container.querySelector("[data-net='hover-empty']")?.textContent).toBe(
    "No network fetch telemetry reported by Admin droplet.",
  );
});

function dialogProps(overrides: Partial<DialogProps> = {}): DialogProps {
  return {
    summary: summary(),
    windowLabel: "15 min",
    scope: "live",
    onScope: vi.fn(),
    hostFilters: [
      { id: "dell-jw22zc3", label: "dell-jw22zc3", colorVar: "--series-1" },
      { id: "dell-fsx3mn2", label: "dell-fsx3mn2", colorVar: "--series-2" },
    ],
    hostId: undefined,
    hostLabel: undefined,
    onHost: vi.fn(),
    ...overrides,
  };
}

test("the dialog lists every resource with totals, and reports scope and host choices", () => {
  const props = dialogProps();
  const view = render(<Dialog {...props} />);
  expect(view.container.querySelectorAll("[data-net='dl-item']")).toHaveLength(6);
  expect(view.container.querySelectorAll("[data-net='dl-item'][data-top]")).toHaveLength(3);
  expect(texts(view.container, "[data-net='popover-stat-value']")).toEqual([
    "55.7 MB/s",
    "21.8 MB/s",
    "6",
  ]);
  const close = view.getByRole("button", { name: "Close network downloads" });
  expect(close.hasAttribute("autofocus")).toBe(true);
  expect(close.getAttribute("popovertarget")).toBe("net-downloads-popover");

  expect(view.getByRole("button", { name: "Live" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(view.getByRole("button", { name: "Window (15 min)" }));
  expect(props.onScope).toHaveBeenCalledWith("window");
  expect(view.getByRole("button", { name: "All hosts" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(view.getByRole("button", { name: "dell-fsx3mn2" }));
  expect(props.onHost).toHaveBeenCalledWith("dell-fsx3mn2");
});

test("the window scope shows bytes, peaks and request counts for one host", () => {
  const view = render(
    <Dialog
      {...dialogProps({
        summary: summary("dell-fsx3mn2"),
        scope: "window",
        hostId: "dell-fsx3mn2",
        hostLabel: "dell-fsx3mn2",
      })}
    />,
  );
  expect(texts(view.container, "[data-net='dl-name']")).toEqual([
    "archive.ubuntu.com",
    "crates.io",
    "actions-cache",
  ]);
  expect(texts(view.container, "[data-net='popover-stat-detail']")).toEqual([
    "Last 15 min",
    "12% cached",
    "Observed",
  ]);
  const first = view.container.querySelector("[data-net='dl-item']");
  expect(texts(first ?? view.container, "[data-net='dl-sub'] > *")).toEqual([
    "APT cache",
    "dell-fsx3mn2 1.3 GB",
    "Peak 14.5 MB/s",
    "396 reqs",
  ]);
  expect(view.getByRole("button", { name: "dell-fsx3mn2" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
});

test("the dialog hides the host filter for a single reporting host and explains no telemetry", () => {
  const view = render(
    <Dialog {...dialogProps({ summary: summary("admin-droplet"), hostFilters: null })} />,
  );
  expect(view.container.querySelector("[data-net='host-filter']")?.hasAttribute("hidden")).toBe(
    true,
  );
  expect(view.container.querySelector("[data-net='hover-empty']")?.textContent).toBe(
    "Awaiting network fetch telemetry from hosts.",
  );
});
