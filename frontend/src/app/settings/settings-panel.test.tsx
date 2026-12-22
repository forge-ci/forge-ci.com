// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SettingsPanel } from "./settings-panel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SettingsPanel (#221)", () => {
  it("renders operating hours only on non-24/7 hosts and hides badge on 24/7 hosts", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("/api/settings/audit")) {
        return Promise.resolve(
          new Response(JSON.stringify([]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            generated_at_ms: 1000,
            can_write: true,
            hosts: ["dell-jw22zc3", "dell-jw09673"],
            operating_hours: {
              "dell-jw22zc3": {
                host: "dell-jw22zc3",
                mode: "scheduled",
                timezone: "America/Los_Angeles",
                days_mask: 127,
                drain_start_local: "22:00",
                force_kill_local: "23:30",
                resume_local: "08:00",
                poweroff_on_drain: true,
                wake_mode: "manual",
                alarm_on_missed_wake: false,
                revision: 1,
                evaluation: {
                  state: "active",
                  is_non_24_7: true,
                  override_active: false,
                  summary: "08:00–22:00 PT (kill 23:30)",
                },
              },
              "dell-jw09673": {
                host: "dell-jw09673",
                mode: "always_on",
                timezone: "UTC",
                days_mask: 127,
                poweroff_on_drain: false,
                wake_mode: "manual",
                alarm_on_missed_wake: false,
                revision: 0,
                evaluation: {
                  state: "always_on",
                  is_non_24_7: false,
                  override_active: false,
                },
              },
            },
            fleet_settings: {},
            schema_specs: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SettingsPanel />);
    const badge = await screen.findByText("08:00–22:00 PT (kill 23:30)");
    expect(badge).toBeTruthy();

    const jw0Card = document.querySelector('[data-settings-host="dell-jw09673"]');
    expect(jw0Card).not.toBeNull();
    expect(jw0Card?.querySelector('[data-ui="operating-hours"]')).toBeNull();
  });
});
