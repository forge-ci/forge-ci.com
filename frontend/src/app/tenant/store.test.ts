// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest";

import { createTenantStore, repositoryKey, scopeKey } from "./store";

afterEach(() => {
  vi.unstubAllGlobals();
});

const snapshot = {
  owner: true,
  install_available: true,
  installation_id: 42,
  repositories: [],
  scopes: [{ id: "build", repositories: [], bytes: 1, quota_bytes: 2 }],
  period: "December 2026",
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

test("the first organization is opened; one that is not the viewer's is refused", async () => {
  respond(Response.json(["acme", "forge-ci"]), Response.json(snapshot));
  const store = createTenantStore();
  await store.getState().start();
  expect(store.getState()).toMatchObject({ org: "acme", revision: 1, status: "" });
  expect(store.getState().snapshot?.period).toBe("December 2026");

  history.replaceState(null, "", "/tenant?org=other");
  respond(Response.json(["acme"]));
  const denied = createTenantStore();
  await denied.getState().start();
  expect(denied.getState()).toMatchObject({
    status: "Organization access denied.",
    snapshot: null,
    orgs: [],
  });
  history.replaceState(null, "", "/tenant");
});

test("a reset reports its audit entry and loads a fresh snapshot", async () => {
  const calls = respond(
    Response.json(["acme"]),
    Response.json(snapshot),
    Response.json({ id: "audit-1" }),
    Response.json(snapshot),
  );
  const store = createTenantStore();
  await store.getState().start();
  store.getState().resetScope("build", "build");
  expect(store.getState().pending.has(scopeKey("build"))).toBe(true);
  await vi.waitFor(() => {
    expect(store.getState().pending.size).toBe(0);
  });
  expect(store.getState()).toMatchObject({
    status: "Scope build reset. Audit entry audit-1.",
    revision: 2,
  });
  expect(calls[2]).toEqual({
    url: "/api/tenant/acme/scopes/build/reset",
    body: '{"confirmation":"build"}',
  });
});

test("a failed action becomes the status and frees its control", async () => {
  respond(Response.json(["acme"]), Response.json(snapshot), new Response(null, { status: 503 }));
  const store = createTenantStore();
  await store.getState().start();
  store.getState().setRepositoryEnabled("example", true);
  expect(store.getState().pending.has(repositoryKey("example"))).toBe(true);
  await vi.waitFor(() => {
    expect(store.getState().pending.size).toBe(0);
  });
  expect(store.getState()).toMatchObject({
    status: "Signal tenant service is unavailable.",
    revision: 1,
  });
});
