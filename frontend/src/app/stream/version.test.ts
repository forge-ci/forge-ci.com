import { describe, expect, it } from "vitest";

import {
  INITIAL_CURSORS,
  isStaleResponse,
  parseStreamVersion,
  reduceStreamEvent,
  shouldApplyHistory,
  shouldApplyHosts,
  type StreamCursors,
  type StreamVersion,
} from "./version";

const v = (epoch: string, sequence: number): StreamVersion => ({ epoch, sequence });

function cursors(partial: Partial<StreamCursors>): StreamCursors {
  return { ...INITIAL_CURSORS, ...partial };
}

describe("parseStreamVersion", () => {
  it("reads epoch:sequence and rejects anything else", () => {
    expect(parseStreamVersion("abc1:42")).toEqual(v("abc1", 42));
    expect(parseStreamVersion("abc:")).toBeNull();
    expect(parseStreamVersion("ABC:1")).toBeNull();
    expect(parseStreamVersion("abc:1:2")).toBeNull();
    expect(parseStreamVersion(null)).toBeNull();
  });
});

describe("reduceStreamEvent", () => {
  it("adopts the first snapshot without resetting or reloading anything", () => {
    const decision = reduceStreamEvent(INITIAL_CURSORS, { kind: "snapshot", id: "a:5" });
    expect(decision.version).toEqual(v("a", 5));
    expect(decision.cursors).toEqual({ stream: v("a", 5), hosts: v("a", 5), history: null });
    expect(decision.applyHosts).toBe(true);
    expect(decision.resetSamples).toBe(false);
    expect(decision.recovering).toBe(false);
    expect(decision.reloadHistory).toBe(false);
  });

  it("drops duplicate and out-of-order events and leaves the cursors untouched", () => {
    const state = cursors({ stream: v("a", 5), hosts: v("a", 5) });
    for (const event of [
      { kind: "sample", id: "a:5" },
      { kind: "sample", id: "a:4" },
      { kind: "gitops", id: "a:5" },
      { kind: "snapshot", id: "a:5" },
      { kind: "sample", id: "not-a-version" },
    ] as const) {
      const decision = reduceStreamEvent(state, event);
      expect(decision.version).toBeNull();
      expect(decision.cursors).toBe(state);
      expect(decision.applyHosts).toBe(false);
    }
  });

  it("drops a delta from another epoch but lets a snapshot switch epochs", () => {
    const state = cursors({ stream: v("a", 9), hosts: v("a", 9), history: v("a", 3) });
    expect(reduceStreamEvent(state, { kind: "sample", id: "b:1" }).version).toBeNull();
    expect(reduceStreamEvent(state, { kind: "gitops", id: "b:1" }).version).toBeNull();

    const decision = reduceStreamEvent(state, { kind: "snapshot", id: "b:1" });
    expect(decision.version).toEqual(v("b", 1));
    expect(decision.resetSamples).toBe(true);
    expect(decision.applyHosts).toBe(true);
    expect(decision.recovering).toBe(true);
    expect(decision.reloadHistory).toBe(true);
    expect(decision.cursors).toEqual({ stream: v("b", 1), hosts: v("b", 1), history: v("a", 3) });
  });

  it("advances the host slice on a newer sample", () => {
    const state = cursors({ stream: v("a", 5), hosts: v("a", 5) });
    const decision = reduceStreamEvent(state, { kind: "sample", id: "a:6" });
    expect(decision.cursors.hosts).toEqual(v("a", 6));
    expect(decision.applyHosts).toBe(true);
    expect(decision.reloadHistory).toBe(false);
  });

  it("advances only the stream cursor on a gitops delta", () => {
    const state = cursors({ stream: v("a", 5), hosts: v("a", 5) });
    const decision = reduceStreamEvent(state, { kind: "gitops", id: "a:6" });
    expect(decision.version).toEqual(v("a", 6));
    expect(decision.applyHosts).toBe(false);
    expect(decision.cursors).toEqual({ stream: v("a", 6), hosts: v("a", 5), history: null });
  });

  it("keeps a host slice that a REST refresh already moved past the event", () => {
    const state = cursors({ stream: v("a", 5), hosts: v("a", 8) });
    const decision = reduceStreamEvent(state, { kind: "sample", id: "a:6" });
    expect(decision.version).toEqual(v("a", 6));
    expect(decision.applyHosts).toBe(false);
    expect(decision.cursors.hosts).toEqual(v("a", 8));
  });

  it("reloads history when the first snapshot is ahead of history already loaded", () => {
    const behind = cursors({ hosts: v("a", 2), history: v("a", 2) });
    const decision = reduceStreamEvent(behind, { kind: "snapshot", id: "a:4" });
    expect(decision.recovering).toBe(false);
    expect(decision.reloadHistory).toBe(true);

    const current = cursors({ history: v("a", 4) });
    expect(reduceStreamEvent(current, { kind: "snapshot", id: "a:4" }).reloadHistory).toBe(false);
  });
});

describe("REST response guards", () => {
  it("applies history only from the stream epoch and only when newer", () => {
    const state = cursors({ stream: v("a", 5), history: v("a", 3) });
    expect(shouldApplyHistory(state, null)).toBe(true);
    expect(shouldApplyHistory(state, v("a", 4))).toBe(true);
    expect(shouldApplyHistory(state, v("a", 3))).toBe(false);
    expect(shouldApplyHistory(state, v("b", 9))).toBe(false);
    expect(shouldApplyHistory(INITIAL_CURSORS, v("b", 9))).toBe(true);
  });

  it("applies a host list unless it is from another epoch or older than the host slice", () => {
    const state = cursors({ stream: v("a", 5), hosts: v("a", 5) });
    expect(shouldApplyHosts(state, null)).toBe(true);
    expect(shouldApplyHosts(state, v("a", 5))).toBe(true);
    expect(shouldApplyHosts(state, v("a", 4))).toBe(false);
    expect(shouldApplyHosts(state, v("b", 9))).toBe(false);
  });

  it("flags responses captured before announced or rendered state", () => {
    expect(isStaleResponse(null, v("a", 5), v("a", 5))).toBe(false);
    expect(isStaleResponse(v("a", 4), v("a", 5), null)).toBe(true);
    expect(isStaleResponse(v("b", 9), v("a", 5), null)).toBe(true);
    expect(isStaleResponse(v("a", 5), v("a", 5), v("a", 6))).toBe(true);
    expect(isStaleResponse(v("a", 6), v("a", 5), v("a", 6))).toBe(false);
  });
});
