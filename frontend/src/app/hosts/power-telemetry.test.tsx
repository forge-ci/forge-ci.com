// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";

import { parseHosts } from "../../api";
import { FIXTURE_NOW } from "../fixtures/git-ops";
import { hostPower, hostStatuses } from "../fixtures/hosts";
import { HostCards } from "./host-cards";
import { hostTiles, type HostView } from "./model";

afterEach(cleanup);

function mergeDiagnostics(
  existing: unknown,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  return typeof existing === "object" && existing !== null ? { ...existing, ...extra } : extra;
}

function viewsWithPower(overrides: Record<string, unknown> = {}): HostView[] {
  const raw = hostStatuses(FIXTURE_NOW);
  const first = raw[0];
  if (first === undefined) throw new Error("missing first host fixture");
  const power = hostPower(FIXTURE_NOW, overrides);
  const patched = [
    {
      ...first,
      power,
      latest:
        first.latest === null
          ? null
          : {
              ...first.latest,
              power,
              diagnostics: mergeDiagnostics(first.latest["diagnostics"], {
                cpu_power_w: power["cpu_power_w"],
                cpu_power_cap_w: power["cpu_cap_w"],
                chassis_power_w: power["chassis_power_w"],
                cpu_freq_avg_mhz: power["avg_freq_mhz"],
              }),
            },
    },
    ...raw.slice(1),
  ];
  return parseHosts(patched).map((status) => ({
    info: status.host,
    latest: status.latest ?? undefined,
    hardware: status.hardware,
    telemetry: {
      ...(status.btrfs_layers === undefined ? {} : { btrfs_layers: status.btrfs_layers }),
      ...(status.disk_janitor === undefined ? {} : { disk_janitor: status.disk_janitor }),
      ...(status.deploy_mode === undefined ? {} : { deploy_mode: status.deploy_mode }),
      ...(status.power === undefined ? {} : { power: status.power }),
    },
  }));
}

test("Hosts tab renders Power tile and Power policy section when power telemetry is present", () => {
  const hosts = viewsWithPower();
  const [live] = hosts;
  if (live?.latest === undefined) throw new Error("missing live host");

  const tiles = hostTiles(live.latest, live.telemetry.power);
  expect(tiles.at(-1)).toEqual({
    label: "Power",
    value: "192 W",
    detail: "Eco · 190 W cap (-37%)",
  });

  const { container } = render(<HostCards hosts={hosts} now={FIXTURE_NOW} />);
  const card = container.querySelector("article[data-ui=card]");
  expect(card?.querySelectorAll("[data-ui=tile]")).toHaveLength(8);
  const powerSection = card?.querySelector('[data-telemetry="power-policy"]');
  expect(powerSection).not.toBeNull();
  expect(powerSection?.textContent).toContain("Power policy");
  expect(powerSection?.textContent).toContain("In sync");
  expect(powerSection?.textContent).toContain("190 W (PL2 220 W)");
  expect(powerSection?.textContent).toContain("324 W / 392 W cap");
  expect(powerSection?.textContent).toContain("C-statesOn");
  expect(powerSection?.textContent).toContain("Sockets: S0 96.1 W · S1 96.3 W");
});

test("Power policy section highlights drifted state with warning pill", () => {
  const { container } = render(
    <HostCards hosts={viewsWithPower({ policy_drift: true })} now={FIXTURE_NOW} />,
  );
  const section = container.querySelector('[data-telemetry="power-policy"]');
  const pill = section?.querySelector('[data-pill="warn"]');
  expect(pill?.textContent).toBe("▲Drifted");
});
