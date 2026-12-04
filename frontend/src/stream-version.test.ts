import { expect, test } from "vitest";

import { acceptStreamVersion } from "./api";

test("dashboard and GitOps ignore older and duplicate versions across snapshots and deltas", () => {
  const snapshot = acceptStreamVersion("epoch:2", null, true);
  const delta = acceptStreamVersion("epoch:3", snapshot, false);
  expect(delta).toEqual({ epoch: "epoch", sequence: 3 });
  expect(acceptStreamVersion("epoch:2", delta, false)).toBeNull();
  expect(acceptStreamVersion("epoch:3", delta, false)).toBeNull();
  expect(acceptStreamVersion("epoch:2", delta, true)).toBeNull();
  expect(acceptStreamVersion("new:1", delta, false)).toBeNull();
  const restarted = acceptStreamVersion("new:1", delta, true);
  expect(restarted).toEqual({ epoch: "new", sequence: 1 });
  expect(acceptStreamVersion("epoch:4", restarted, false)).toBeNull();
});
