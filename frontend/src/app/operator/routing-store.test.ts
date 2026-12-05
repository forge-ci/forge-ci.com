// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest";

import type { AuditEntry } from "../../operator-schemas";
import {
  createRoutingStore,
  isActiveOverride,
  overrideTarget,
  timeRemaining,
} from "./routing-store";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const NOW = Date.UTC(2026, 10, 30, 12);
const entry: AuditEntry = {
  id: 1,
  kind: "force_hosted",
  repo: "forge-ci/example",
  lane: "obs-rust",
  enabled: true,
  active: true,
  actor: "github:42",
  reason: "Dell maintenance",
  created_ms: NOW,
  expires_ms: NOW + 90_000,
};

interface Call {
  readonly url: string;
  readonly body: string;
}

/** Answer the next requests with `bodies`, in order, and record what was asked. */
function respond(...bodies: readonly (Response | object)[]): Call[] {
  const queue = bodies.map((body) => (body instanceof Response ? body : Response.json(body)));
  const calls: Call[] = [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, body: typeof init?.body === "string" ? init.body : "" });
    const next = queue.shift();
    return next === undefined
      ? Promise.reject(new Error(`Unexpected request to ${url}`))
      : Promise.resolve(next);
  });
  return calls;
}

test("an override is named by its scope and ends when its expiry passes", () => {
  expect(overrideTarget(entry)).toBe("Force hosted · forge-ci/example · obs-rust");
  expect(overrideTarget({ ...entry, kind: "drain" })).toBe("Fleet drain");
  expect(timeRemaining(entry, NOW)).toBe("2 min left");
  expect(timeRemaining(entry, NOW + 40_000)).toBe("less than a minute left");
  expect(isActiveOverride(entry, NOW + 89_999)).toBe(true);
  expect(isActiveOverride(entry, NOW + 90_000)).toBe(false);
  expect(isActiveOverride({ ...entry, active: false }, NOW)).toBe(false);
});

test("earlier pages are added to the audit; a failed first read makes overrides unavailable", async () => {
  respond(
    { entries: [entry], next_before: 1 },
    { entries: [{ ...entry, id: 0 }], next_before: null },
  );
  const store = createRoutingStore();
  expect(store.getState().overrides).toBe("loading");
  await store.getState().loadAudit();
  expect(store.getState()).toMatchObject({ overrides: "ready", cursor: 1, loading: false });
  await store.getState().loadAudit(1);
  expect(store.getState().commands.map((item) => item.id)).toEqual([1, 0]);
  expect(store.getState().cursor).toBeNull();

  respond(Response.json({ detail: "Signal is unavailable." }, { status: 503 }));
  const failed = createRoutingStore();
  await failed.getState().loadAudit();
  expect(failed.getState()).toMatchObject({
    overrides: "unavailable",
    auditMessage: "Signal is unavailable.",
    loading: false,
  });
});

test("ending an override fills the form in; a past expiry is refused before any request", async () => {
  vi.useFakeTimers({ now: NOW });
  const calls = respond();
  const store = createRoutingStore();
  store.getState().prepareEnd(entry);
  expect(store.getState().form).toEqual({
    kind: "force_hosted",
    enabled: "false",
    repo: "forge-ci/example",
    lane: "obs-rust",
    reason: "",
    expiry: "",
  });
  store.getState().setField({ reason: "Dell is back", expiry: "2020-01-01T00:00" });
  await store.getState().record();
  expect(store.getState().formErrors).toEqual(["Enter a reason and a future expiry."]);
  expect(calls).toEqual([]);
});

test("a recorded command resets the form and reloads the audit; field errors are listed", async () => {
  vi.useFakeTimers({ now: NOW });
  const calls = respond({}, { entries: [entry], next_before: null });
  const store = createRoutingStore();
  store.getState().setField({
    kind: "drain",
    repo: "ignored",
    reason: " Kernel update ",
    expiry: "2099-01-01T00:00",
  });
  await store.getState().record();
  expect(calls[0]?.url).toBe("/api/operator/toggles");
  expect(calls[0]?.body).toContain('"repo":"","lane":"","reason":"Kernel update"');
  expect(store.getState()).toMatchObject({
    formResult: "Signal recorded the routing command.",
    recording: false,
    commands: [entry],
  });
  expect(store.getState().form.reason).toBe("");

  respond(
    Response.json({ detail: [{ loc: ["body", "reason"], msg: "Too long" }] }, { status: 422 }),
  );
  store.getState().setField({ reason: "x", expiry: "2099-01-01T00:00" });
  await store.getState().record();
  expect(store.getState().formErrors).toEqual(["reason — Too long"]);
});
