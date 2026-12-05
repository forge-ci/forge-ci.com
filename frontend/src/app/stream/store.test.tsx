// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, expect, it } from "vitest";

import { createStreamStore, useStreamStore, type StreamStore } from "./store";

afterEach(cleanup);

it("keeps cursors from accepted events and ignores rejected ones", () => {
  const store = createStreamStore();
  expect(store.getState().receive({ kind: "snapshot", id: "a:3" }).applyHosts).toBe(true);
  const before = store.getState().cursors;
  expect(store.getState().receive({ kind: "sample", id: "a:2" }).version).toBeNull();
  expect(store.getState().cursors).toBe(before);
  store.getState().receive({ kind: "gitops", id: "a:4" });
  expect(store.getState().cursors).toEqual({
    stream: { epoch: "a", sequence: 4 },
    hosts: { epoch: "a", sequence: 3 },
    history: null,
  });
});

it("adopts REST responses only when they are not stale", () => {
  const store = createStreamStore();
  store.getState().receive({ kind: "snapshot", id: "a:5" });
  expect(store.getState().adoptHosts({ epoch: "a", sequence: 4 })).toBe(false);
  expect(store.getState().adoptHosts({ epoch: "a", sequence: 7 })).toBe(true);
  expect(store.getState().adoptHosts(null)).toBe(true);
  expect(store.getState().cursors.hosts).toEqual({ epoch: "a", sequence: 7 });

  expect(store.getState().adoptHistory({ epoch: "b", sequence: 9 })).toBe(false);
  expect(store.getState().adoptHistory({ epoch: "a", sequence: 5 })).toBe(true);
  expect(store.getState().adoptHistory({ epoch: "a", sequence: 5 })).toBe(false);
  expect(store.getState().adoptHistory(null)).toBe(true);
  expect(store.getState().cursors.history).toBeNull();
});

function ConnectionLabel({ store }: { readonly store: StreamStore }): ReactElement {
  const connected = useStreamStore((state) => state.connected, store);
  return <p>{connected ? "Streaming" : "Reconnecting"}</p>;
}

it("re-renders a React subscriber when its slice changes", () => {
  const store = createStreamStore();
  render(<ConnectionLabel store={store} />);
  expect(screen.getByText("Reconnecting")).toBeDefined();
  act(() => {
    store.getState().setConnected(true);
  });
  expect(screen.getByText("Streaming")).toBeDefined();
});
