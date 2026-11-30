// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

import { mountFleetPolicy } from "./git-ops-fleet";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

it("shows reported host state and records drain and undo requests", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  const fetcher = vi.spyOn(globalThis, "fetch");
  fetcher
    .mockResolvedValueOnce(
      Response.json({
        always_drain_before_update: true,
        update_deadline_minutes: 90,
        max_request_deadline_minutes: 360,
        signal_policy_hash: "sha256:policy",
        hosts: [
          {
            host: "dell-jw22zc3",
            state: "draining",
            busy: 1,
            capacity: 24,
            queued: 2,
            drain: { owner: "operator", reason: "maintenance", expires_at: 1800 },
            deploy: { owner: "operator", step: "draining", ref: "abc123" },
          },
          {
            host: "dell-fsx3mn2",
            state: "offline",
            busy: null,
            capacity: null,
            queued: null,
            drain: null,
            deploy: null,
          },
        ],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ id: "drain-request", expires_at: 1800 }, { status: 202 }),
    )
    .mockResolvedValueOnce(
      Response.json({ id: "undo-request", expires_at: null }, { status: 202 }),
    );

  const panel = document.createElement("div");
  document.body.append(panel);
  mountFleetPolicy(panel);
  await vi.waitFor(() => {
    expect(panel.textContent).toContain("abc123");
  });
  expect(panel.textContent).toContain("Always drain before a host update");
  expect(panel.textContent).toContain("Drain owner · operator");
  expect(panel.textContent).toContain("Reason · maintenance");
  expect(panel.textContent).toContain("Offline");

  const form = panel.querySelector("form");
  const reason = form?.querySelector("input") ?? null;
  const action = form?.querySelectorAll("select")[1];
  const deadline = form?.querySelector<HTMLInputElement>('input[type="number"]') ?? null;
  if (form === null || reason === null || action === undefined || deadline === null)
    throw new Error("Missing request form");
  expect(deadline.value).toBe("90");
  reason.value = "kernel update";
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => {
    expect(panel.textContent).toContain("drain-request");
  });
  expect(fetcher).toHaveBeenNthCalledWith(2, "/api/git-ops/fleet/dell-jw22zc3/requests", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "drain", reason: "kernel update", deadline_minutes: 90 }),
  });

  action.value = "undrain";
  action.dispatchEvent(new Event("change"));
  expect(deadline.disabled).toBe(true);
  reason.value = "update cancelled";
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => {
    expect(panel.textContent).toContain("undo-request");
  });
  expect(fetcher).toHaveBeenNthCalledWith(3, "/api/git-ops/fleet/dell-jw22zc3/requests", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "undrain", reason: "update cancelled" }),
  });
  expect(panel.querySelector("tbody")?.textContent).toContain("Draining");
});
