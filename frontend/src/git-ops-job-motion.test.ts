// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

import { collapseCompleted, expandArriving } from "./git-ops-job-motion";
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
