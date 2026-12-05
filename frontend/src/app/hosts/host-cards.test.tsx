// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";

import { parseHosts } from "../../api";
import { hostStatuses } from "../fixtures/hosts";
import { FIXTURE_NOW } from "../fixtures/git-ops";
import { HostCards, HostTable } from "./host-cards";
import { hostStatus, type HostView } from "./model";

afterEach(cleanup);

function views(): HostView[] {
  return parseHosts(hostStatuses()).map((status) => ({
    info: status.host,
    latest: status.latest ?? undefined,
    hardware: status.hardware,
    telemetry: {
      ...(status.btrfs_layers === undefined ? {} : { btrfs_layers: status.btrfs_layers }),
      ...(status.disk_janitor === undefined ? {} : { disk_janitor: status.disk_janitor }),
      ...(status.deploy_mode === undefined ? {} : { deploy_mode: status.deploy_mode }),
    },
  }));
}

test("a host is live for 20 seconds after its last sample, then silent", () => {
  const [live] = views();
  if (live?.latest === undefined) throw new Error("fixture has no live sample");
  expect(hostStatus(live.latest, live.latest.ts + 20)).toEqual({ kind: "live", text: "Live" });
  expect(hostStatus(live.latest, live.latest.ts + 21).kind).toBe("stale");
  expect(hostStatus(undefined, FIXTURE_NOW)).toEqual({ kind: "none", text: "No data yet" });
});

test("cards show status, hardware, tiles and the legacy telemetry sections", () => {
  const { container } = render(<HostCards hosts={views()} now={FIXTURE_NOW} />);
  const cards = [...container.querySelectorAll("article[data-ui=card]")];
  expect(cards).toHaveLength(3);
  const [live, silent, missing] = cards;

  expect(live?.querySelector("[data-status=live]")?.textContent).toBe("●Live");
  expect(live?.querySelectorAll("[data-ui=tile]")).toHaveLength(6);
  expect(live?.querySelector("[data-ui=hardware]")?.getAttribute("title")).toContain("nvme0n1");
  expect(
    [...(live?.querySelectorAll("[data-telemetry]") ?? [])].map((section) =>
      section.getAttribute("data-telemetry"),
    ),
  ).toEqual(["deploy-mode", "btrfs-layers", "disk-janitor"]);

  expect(silent?.querySelector("[data-status=stale]")?.textContent).toBe("▲Silent for 5m");
  expect(silent?.querySelector("[data-telemetry]")).toBeNull();

  expect(missing?.querySelector("[data-status=none]")?.textContent).toBe("○No data yet");
  expect(missing?.querySelector("[data-ui=hardware][data-missing]")).not.toBeNull();
  expect(missing?.querySelector("[data-ui=tiles]")?.textContent).toContain(
    "Waiting for the first sample",
  );
});

test("a refresh keeps each card node and updates its values", () => {
  const hosts = views();
  const { container, rerender } = render(<HostCards hosts={hosts} now={FIXTURE_NOW} />);
  const before = container.querySelector("article[data-ui=card]");
  rerender(<HostCards hosts={hosts} now={FIXTURE_NOW + 60} />);
  expect(container.querySelector("article[data-ui=card]")).toBe(before);
  expect(before?.querySelector("[data-ui=status]")?.textContent).toBe("▲Silent for 1m");
});

test("table rows list the latest values, and dashes for a host without samples", () => {
  const { container } = render(<HostTable hosts={views()} now={FIXTURE_NOW} />);
  expect(container.querySelector('[role="region"]')?.getAttribute("tabindex")).toBe("0");
  const rows = [...container.querySelectorAll("tbody tr")].map((row) =>
    [...row.children].map((cell) => cell.textContent),
  );
  expect(rows).toHaveLength(3);
  expect(rows[0]?.slice(0, 4)).toEqual(["dell-fsx3mn2", "29%", "50.0 GiB / 128 GiB", "30.40"]);
  expect(rows[1]?.at(-1)).toBe("5m ago");
  expect(rows[2]).toEqual(["Admin droplet", "—", "—", "—", "—", "—", "—", "—", "—", "never"]);
});
