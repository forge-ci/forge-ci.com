// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { hasSelectionIn, UpdateGate } from "./live-dom";

describe("selection guard", () => {
  it("detects a selection inside the root and defers updates until it clears", () => {
    const rootEl = document.createElement("div");
    const outside = document.createElement("p");
    outside.textContent = "outside";
    const inside = document.createElement("p");
    inside.textContent = "inside text";
    rootEl.append(inside);
    document.body.replaceChildren(rootEl, outside);
    const gate = new UpdateGate(rootEl);
    const selection = document.getSelection();
    if (selection === null) throw new Error("no selection API");

    const range = document.createRange();
    range.selectNodeContents(inside);
    selection.removeAllRanges();
    selection.addRange(range);
    expect(hasSelectionIn(rootEl, selection)).toBe(true);

    let runs = 0;
    expect(gate.run(() => (runs += 1))).toBe(false);
    expect(gate.deferred).toBe(true);
    expect(runs).toBe(0);

    selection.removeAllRanges();
    gate.flush();
    expect(runs).toBe(1);
    expect(gate.deferred).toBe(false);

    const away = document.createRange();
    away.selectNodeContents(outside);
    selection.addRange(away);
    expect(hasSelectionIn(rootEl, selection)).toBe(false);
    expect(gate.run(() => (runs += 1))).toBe(true);
    expect(runs).toBe(2);
  });

  it("notifies onDeferredChange and flushes on pointerout when leaving a table", () => {
    const rootEl = document.createElement("div");
    const tbl = document.createElement("table");
    const link = document.createElement("a");
    link.href = "#";
    link.textContent = "Logs";
    tbl.append(link);
    rootEl.append(tbl);
    document.body.replaceChildren(rootEl);

    const states: boolean[] = [];
    const gate = new UpdateGate(rootEl, document, (deferred) => {
      states.push(deferred);
    });

    link.focus();
    let runs = 0;
    expect(gate.run(() => (runs += 1))).toBe(false);
    expect(states).toEqual([true]);
    expect(runs).toBe(0);

    link.blur();
    tbl.dispatchEvent(new Event("pointerout", { bubbles: true }));
    expect(runs).toBe(1);
    expect(gate.deferred).toBe(false);
    expect(states).toEqual([true, false]);
  });

  it("removes document and root listeners and cancels deferred updates on dispose()", () => {
    const rootEl = document.createElement("div");
    const tbl = document.createElement("table");
    const link = document.createElement("a");
    link.href = "#";
    link.textContent = "Row";
    tbl.append(link);
    rootEl.append(tbl);
    document.body.replaceChildren(rootEl);

    const states: boolean[] = [];
    const gate = new UpdateGate(rootEl, document, (deferred) => {
      states.push(deferred);
    });

    link.focus();
    let runs = 0;
    expect(gate.run(() => (runs += 1))).toBe(false);
    expect(gate.deferred).toBe(true);

    gate.dispose();
    expect(gate.deferred).toBe(false);

    link.blur();
    document.dispatchEvent(new Event("selectionchange"));
    tbl.dispatchEvent(new Event("pointerout", { bubbles: true }));
    rootEl.dispatchEvent(new Event("pointerleave"));
    tbl.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
    expect(runs).toBe(0);
    expect(gate.run(() => (runs += 1))).toBe(false);
    expect(runs).toBe(0);
    expect(states).toEqual([true]);
  });
});

describe("parseAttestation", () => {
  it("parses requests and drops malformed ones", async () => {
    const { parseAttestation } = await import("./api");
    const parsed = parseAttestation({
      running: 2,
      cpu_pct: 40.5,
      observed_at: 10,
      requests: [
        { command: "soldr cargo clippy -p clud", crate: "clud", elapsed_s: 30, cpu_pct: 20 },
        { command: 5 },
      ],
    });
    expect(parsed?.requests).toEqual([
      { command: "soldr cargo clippy -p clud", crate: "clud", elapsedS: 30, cpuPct: 20 },
    ]);
    expect(parseAttestation(null)).toBeUndefined();
    expect(parseAttestation({ running: "x" })).toBeUndefined();
  });
});
