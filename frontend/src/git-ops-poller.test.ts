// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

import { createPoller } from "./git-ops-poller";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it("aborts in-flight fetch when an ancestor tab panel becomes hidden", async () => {
  const outer = document.createElement("div");
  const panel = document.createElement("div");
  outer.append(panel);
  document.body.append(outer);

  const signals: AbortSignal[] = [];
  const poller = createPoller({
    panel,
    intervalMs: 60_000,
    isPaused: () => false,
    run: (signal) => {
      signals.push(signal);
      return new Promise<void>(() => undefined);
    },
  });

  expect(signals).toHaveLength(1);
  expect(signals[0]?.aborted).toBe(false);

  outer.hidden = true;
  await vi.waitFor(() => {
    expect(signals[0]?.aborted).toBe(true);
  });

  poller.dispose();
});
