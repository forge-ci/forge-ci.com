import { mountIsland } from "./app/island";
import { HistoryControls, historyControlsProps } from "./app/shell/history-controls";
// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import {
  DashboardHistoryController,
  describeDashboardHash,
  formatDashboardHash,
  parseDashboardRoute,
} from "./dashboard-history";

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

function mountHistoryControls(history: DashboardHistoryController): {
  element: HTMLElement;
  dispose: () => void;
} {
  const element = document.createElement("div");
  const island = mountIsland(element, HistoryControls);
  const sync = (): void => {
    island.render(historyControlsProps(history));
  };
  const unsubscribe = history.subscribe(sync);
  sync();
  return {
    element,
    dispose: (): void => {
      unsubscribe();
      island.unmount();
    },
  };
}

describe("dashboard hash routing", () => {
  it("parses and formats #-anchor routes across tabs, GitOps sub-tabs, and filter queries", () => {
    expect(parseDashboardRoute("https://forge-ci.com/dashboard")).toEqual({
      tab: "utilization",
      gitOpsView: "jobs",
      params: new URLSearchParams(),
    });

    const queued = parseDashboardRoute(
      "https://forge-ci.com/dashboard#gitops?status=queued&org=forge-ci",
    );
    expect(queued.tab).toBe("git-ops");
    expect(queued.gitOpsView).toBe("jobs");
    expect(queued.params.get("status")).toBe("queued");
    expect(queued.params.get("org")).toBe("forge-ci");
    expect(formatDashboardHash(queued)).toBe("#gitops?status=queued&org=forge-ci");

    const fleet = parseDashboardRoute("https://forge-ci.com/dashboard#gitops/fleet");
    expect(fleet.tab).toBe("git-ops");
    expect(fleet.gitOpsView).toBe("fleet");
    expect(formatDashboardHash(fleet)).toBe("#gitops/fleet");

    const hosts = parseDashboardRoute("https://forge-ci.com/dashboard#hosts");
    expect(hosts.tab).toBe("hosts");
    expect(formatDashboardHash(hosts)).toBe("#hosts");
  });

  it("imports legacy ?status=...&view=... search params into GitOps route on initial load", () => {
    const legacy = parseDashboardRoute("https://forge-ci.com/dashboard?status=queued&view=audit");
    expect(legacy.tab).toBe("git-ops");
    expect(legacy.gitOpsView).toBe("audit");
    expect(legacy.params.get("status")).toBe("queued");
  });

  it("redirects legacy #cpu hash into Utilization with CPU timing drill-down open", () => {
    const cpuLegacy = parseDashboardRoute("https://forge-ci.com/dashboard#cpu");
    expect(cpuLegacy.tab).toBe("utilization");
    expect(cpuLegacy.params.get("cpu")).toBe("timing");
    expect(formatDashboardHash(cpuLegacy)).toBe("#utilization?cpu=timing");
    expect(describeDashboardHash("#cpu")).toBe("Utilization · CPU timing");
    expect(describeDashboardHash("#utilization?cpu=timing")).toBe("Utilization · CPU timing");
  });

  it("describes destination hashes cleanly for Back/Forward tooltips", () => {
    expect(describeDashboardHash("#utilization")).toBe("Utilization");
    expect(describeDashboardHash("#gitops")).toBe("GitOps");
    expect(describeDashboardHash("#gitops?status=queued")).toBe("GitOps · queued");
    expect(describeDashboardHash("#gitops/fleet")).toBe("GitOps · Fleet policy");
    expect(describeDashboardHash("#gitops?group=org")).toBe("GitOps · By org");
  });
});

describe("DashboardHistoryController & simulated Back/Forward buttons", () => {
  it("traverses push history with goBack/goForward and syncs simulated button states", () => {
    window.history.replaceState(null, "", "/dashboard#utilization");
    const history = new DashboardHistoryController();
    const controls = mountHistoryControls(history);
    const backBtn = controls.element.querySelector<HTMLButtonElement>(
      '[data-history-action="back"]',
    );
    const fwdBtn = controls.element.querySelector<HTMLButtonElement>(
      '[data-history-action="forward"]',
    );

    expect(backBtn?.disabled).toBe(true);
    expect(fwdBtn?.disabled).toBe(true);

    history.navigate({ tab: "git-ops", gitOpsView: "jobs", params: new URLSearchParams() }, "push");
    expect(window.location.hash).toBe("#gitops");
    expect(backBtn?.disabled).toBe(false);
    expect(backBtn?.title).toBe("Back to Utilization");
    expect(fwdBtn?.disabled).toBe(true);

    history.navigate(
      { tab: "git-ops", gitOpsView: "jobs", params: new URLSearchParams("status=queued") },
      "push",
    );
    expect(window.location.hash).toBe("#gitops?status=queued");
    expect(backBtn?.title).toBe("Back to GitOps");

    backBtn?.click();
    expect(window.location.hash).toBe("#gitops");
    expect(fwdBtn?.disabled).toBe(false);
    expect(fwdBtn?.title).toBe("Forward to GitOps · queued");

    backBtn?.click();
    expect(window.location.hash).toBe("#utilization");
    expect(backBtn?.disabled).toBe(true);
    expect(fwdBtn?.title).toBe("Forward to GitOps");

    fwdBtn?.click();
    expect(window.location.hash).toBe("#gitops");

    // Navigating to a new destination truncates forward stack cleanly.
    history.navigate({ tab: "hosts", gitOpsView: "jobs", params: new URLSearchParams() }, "push");
    expect(window.location.hash).toBe("#hosts");
    expect(fwdBtn?.disabled).toBe(true);

    controls.dispose();
    history.dispose();
  });
});
