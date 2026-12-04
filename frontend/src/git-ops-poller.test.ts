// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

import { createPoller } from "./git-ops-poller";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
});

it("aborts in-flight fetch when an ancestor tab panel becomes hidden", async () => {
  const outer = document.createElement("div");
  const panel = document.createElement("div");
  outer.append(panel);
  document.body.append(outer);

  const signals: AbortSignal[] = [];
  const run = vi.fn((signal: AbortSignal) => {
    signals.push(signal);
    return new Promise<void>((resolve) => {
      signal.addEventListener(
        "abort",
        () => {
          resolve();
        },
        { once: true },
      );
    });
  });
  const poller = createPoller({
    panel,
    intervalMs: 60_000,
    isPaused: () => false,
    run,
  });

  expect(signals).toHaveLength(1);
  expect(signals[0]?.aborted).toBe(false);

  outer.hidden = true;
  await run.mock.results[0]?.value;
  expect(signals[0]?.aborted).toBe(true);
  poller.dispose();
});

it("cancels pending sseTimer when document becomes hidden", async () => {
  vi.useFakeTimers();
  let visibility: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });

  const panel = document.createElement("div");
  document.body.append(panel);
  const run = vi.fn(() => Promise.resolve());
  const poller = createPoller({
    panel,
    intervalMs: 60_000,
    sseDebounceMs: 250,
    immediate: false,
    isPaused: () => false,
    run,
  });

  poller.notify();
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(500);
  expect(run).not.toHaveBeenCalled();

  poller.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("aborts a hung run after timeoutMs and leaves zero timers on dispose()", async () => {
  vi.useFakeTimers();
  const panel = document.createElement("div");
  document.body.append(panel);

  const signals: AbortSignal[] = [];
  const poller = createPoller({
    panel,
    intervalMs: 10_000,
    timeoutMs: 1_000,
    isPaused: () => false,
    run: (signal) => {
      signals.push(signal);
      return new Promise<void>(() => undefined);
    },
  });

  expect(signals).toHaveLength(1);
  expect(signals[0]?.aborted).toBe(false);

  await vi.advanceTimersByTimeAsync(1_000);
  expect(signals[0]?.aborted).toBe(true);

  // Next interval tick can run because the timed-out controller was released.
  await vi.advanceTimersByTimeAsync(9_000);
  expect(signals).toHaveLength(2);
  expect(signals[1]?.aborted).toBe(false);

  poller.notify();
  poller.dispose();
  expect(signals[1]?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
