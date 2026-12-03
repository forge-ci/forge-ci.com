// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

import { collapseCompleted, expandArriving, unwrapMotionClips } from "./git-ops-job-motion";
import styles from "./git-ops.module.css";

interface MockAnimationRecord {
  readonly cancel: ReturnType<typeof vi.fn>;
}

function installAnimateMock(autoResolve: boolean): MockAnimationRecord[] {
  const records: MockAnimationRecord[] = [];
  Element.prototype.animate = vi.fn(() => {
    const finished = autoResolve
      ? Promise.resolve({} as Animation)
      : new Promise<Animation>(() => {
          return undefined;
        });
    const cancel = vi.fn();
    records.push({ cancel });
    return { cancel, finished } as unknown as Animation;
  });
  return records;
}

function buildGroup(rowCount: number): {
  details: HTMLDetailsElement;
  rows: HTMLTableRowElement[];
} {
  const details = document.createElement("details");
  details.open = true;
  const table = document.createElement("table");
  const tbody = document.createElement("tbody");
  const rows: HTMLTableRowElement[] = [];
  for (let i = 0; i < rowCount; i += 1) {
    const tr = document.createElement("tr");
    for (let c = 0; c < 3; c += 1) {
      const td = document.createElement("td");
      const link = document.createElement("a");
      link.href = "https://example.com";
      link.textContent = `cell-${String(i)}-${String(c)}`;
      td.append(link);
      tr.append(td);
    }
    tbody.append(tr);
    rows.push(tr);
  }
  table.append(tbody);
  details.append(table);
  document.body.append(details);
  return { details, rows };
}

function firstRow(rows: readonly HTMLTableRowElement[]): HTMLTableRowElement {
  const row = rows[0];
  if (row === undefined) throw new Error("expected at least one row");
  return row;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it("cancels all animations created by collapseCompleted after settling", async () => {
  const records = installAnimateMock(true);
  const { rows } = buildGroup(2);
  await collapseCompleted([firstRow(rows)]);
  expect(records.length).toBeGreaterThan(0);
  for (const record of records) {
    expect(record.cancel).toHaveBeenCalledTimes(1);
  }
});

it("cancels stalled collapseCompleted animations on AbortSignal and unwraps clips cleanly", async () => {
  const records = installAnimateMock(false);
  const { rows } = buildGroup(2);
  const row = firstRow(rows);
  const controller = new AbortController();

  const first = collapseCompleted([row], controller.signal);
  expect(records.length).toBe(6);
  controller.abort();
  await first;
  for (const record of records) {
    expect(record.cancel).toHaveBeenCalledTimes(1);
  }
  for (const cell of row.cells) {
    expect(cell.querySelectorAll(`.${styles.opsJobMotionClip}`).length).toBe(0);
  }

  // Calling collapseCompleted again on the same row and aborting leaves zero clips behind.
  const secondController = new AbortController();
  const second = collapseCompleted([row], secondController.signal);
  secondController.abort();
  await second;
  for (const cell of row.cells) {
    expect(cell.querySelectorAll(`.${styles.opsJobMotionClip}`).length).toBe(0);
  }
});

it("skips per-cell animations when row burst exceeds MAX_ANIMATED_ROWS", async () => {
  const records = installAnimateMock(true);
  const { rows } = buildGroup(26);
  await collapseCompleted(rows);
  await expandArriving(rows);
  expect(records).toHaveLength(0);
});

it("unblocks and cancels stalled animations via safety timeout when timeline is suspended", async () => {
  vi.useFakeTimers();
  const records = installAnimateMock(false);
  const { rows } = buildGroup(2);

  const pending = collapseCompleted([firstRow(rows)]);
  expect(records.length).toBe(6);
  await vi.advanceTimersByTimeAsync(1000);
  await pending;

  for (const record of records) {
    expect(record.cancel).toHaveBeenCalledTimes(1);
  }
});

it("cancels both space and color animations in expandArriving on completion", async () => {
  const records = installAnimateMock(true);
  const { rows } = buildGroup(2);
  const row = firstRow(rows);
  const controller = new AbortController();

  await expandArriving([row], controller.signal);
  expect(records.length).toBeGreaterThan(6);
  for (const record of records) {
    expect(record.cancel).toHaveBeenCalledTimes(1);
  }
  for (const cell of row.cells) {
    expect(cell.querySelector(`.${styles.opsJobMotionClip}`)).toBeNull();
  }
});

interface TraceEvent {
  readonly kind: "read" | "write";
  readonly op: string;
}

function countWriteToReadTransitions(events: readonly TraceEvent[]): number {
  let count = 0;
  for (let i = 1; i < events.length; i += 1) {
    if (events[i - 1]?.kind === "write" && events[i]?.kind === "read") {
      count += 1;
    }
  }
  return count;
}

function wrapMethod(target: object, key: string, onCall: () => void): () => void {
  const original = Reflect.get(target, key) as (...args: unknown[]) => unknown;
  Reflect.set(target, key, function (this: unknown, ...args: unknown[]): unknown {
    onCall();
    return Reflect.apply(original, this, args);
  });
  return (): void => {
    Reflect.set(target, key, original);
  };
}

function installLayoutThrashTrace(): {
  readonly events: TraceEvent[];
  readonly resolvePending: () => void;
  readonly restore: () => void;
} {
  const events: TraceEvent[] = [];
  const resolvers: (() => void)[] = [];
  const classListProto = Object.getPrototypeOf(document.body.classList) as object;
  const origAnimate = Reflect.get(Element.prototype, "animate") as unknown;

  const restorers = [
    wrapMethod(Element.prototype, "getBoundingClientRect", () => {
      events.push({ kind: "read", op: "getBoundingClientRect" });
    }),
    wrapMethod(window, "getComputedStyle", () => {
      events.push({ kind: "read", op: "getComputedStyle" });
    }),
    wrapMethod(Element.prototype, "append", () => {
      events.push({ kind: "write", op: "append" });
    }),
    wrapMethod(Element.prototype, "replaceChildren", () => {
      events.push({ kind: "write", op: "replaceChildren" });
    }),
    wrapMethod(classListProto, "add", () => {
      events.push({ kind: "write", op: "classList.add" });
    }),
    wrapMethod(classListProto, "remove", () => {
      events.push({ kind: "write", op: "classList.remove" });
    }),
  ];

  Element.prototype.animate = function (): Animation {
    events.push({ kind: "write", op: "animate" });
    const finished = new Promise<Animation>((resolve) => {
      resolvers.push(() => {
        resolve({} as Animation);
      });
    });
    return { cancel: vi.fn(), finished } as unknown as Animation;
  };

  return {
    events,
    resolvePending: (): void => {
      const pending = resolvers.splice(0, resolvers.length);
      for (const fn of pending) fn();
    },
    restore: (): void => {
      for (const restoreFn of restorers) restoreFn();
      Reflect.set(Element.prototype, "animate", origAnimate);
    },
  };
}

it("executes collapseCompleted with zero WRITE -> READ layout-thrash transitions", async () => {
  const { rows } = buildGroup(3);
  const partialRows = rows.slice(0, 2);
  const trace = installLayoutThrashTrace();
  try {
    const pending = collapseCompleted(partialRows);
    expect(trace.events.some((e) => e.kind === "read")).toBe(true);
    expect(trace.events.some((e) => e.kind === "write")).toBe(true);
    expect(countWriteToReadTransitions(trace.events)).toBe(0);

    trace.resolvePending();
    await pending;
    expect(countWriteToReadTransitions(trace.events)).toBe(0);
    // Normal completion always cleans up clip wrappers so abandoned callers cannot leak DOM.
    for (const row of partialRows) {
      for (const cell of row.cells) {
        expect(cell.querySelector(`.${styles.opsJobMotionClip}`)).toBeNull();
      }
    }

    // Full-group collapse also has zero WRITE -> READ transitions.
    trace.events.length = 0;
    const fullPending = collapseCompleted(rows);
    expect(trace.events.some((e) => e.kind === "read")).toBe(true);
    expect(trace.events.some((e) => e.kind === "write")).toBe(true);
    expect(countWriteToReadTransitions(trace.events)).toBe(0);
    trace.resolvePending();
    await fullPending;
    expect(countWriteToReadTransitions(trace.events)).toBe(0);
  } finally {
    trace.restore();
  }
});

it("executes expandArriving with zero WRITE -> READ layout-thrash transitions in both phases", async () => {
  const { rows } = buildGroup(3);
  const arriving = rows.slice(0, 2);
  const trace = installLayoutThrashTrace();
  try {
    const pending = expandArriving(arriving);

    // Phase A (space expansion): all reads happen before opsJobEntering/clip writes and animations.
    expect(trace.events.some((e) => e.kind === "read")).toBe(true);
    expect(trace.events.some((e) => e.kind === "write")).toBe(true);
    expect(countWriteToReadTransitions(trace.events)).toBe(0);

    // Advance to Phase B (color transition): all getComputedStyle reads happen before class/DOM writes.
    trace.events.length = 0;
    trace.resolvePending();
    await vi.waitFor(() => {
      expect(trace.events.some((e) => e.op === "animate")).toBe(true);
    });
    expect(trace.events.some((e) => e.op === "getComputedStyle")).toBe(true);
    expect(trace.events.some((e) => e.op === "replaceChildren")).toBe(true);
    expect(countWriteToReadTransitions(trace.events)).toBe(0);

    trace.resolvePending();
    await pending;
    for (const row of arriving) {
      expect(row.classList.contains(styles.opsJobEntering)).toBe(false);
      for (const cell of row.cells) {
        expect(cell.querySelector(`.${styles.opsJobMotionClip}`)).toBeNull();
      }
    }
  } finally {
    trace.restore();
  }
});

it("unwrapMotionClips synchronously cleans up active motion wrappers", () => {
  installAnimateMock(false);
  const { details, rows } = buildGroup(2);
  const row = firstRow(rows);
  void collapseCompleted([row]);
  expect(row.querySelectorAll(`.${styles.opsJobMotionClip}`).length).toBe(3);

  unwrapMotionClips([row]);
  expect(details.classList.contains(styles.opsJobMotionClip)).toBe(false);
  expect(row.querySelectorAll(`.${styles.opsJobMotionClip}`).length).toBe(0);
});
