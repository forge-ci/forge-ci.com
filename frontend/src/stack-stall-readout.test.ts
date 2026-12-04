import { expect, it } from "vitest";

import { METRIC_FIELDS, parseSample } from "./api";
import { stackStallReadout } from "./stack-stall-readout";

it.each(["ebpf", "proxy"])("labels server-reported %s stack attribution", (source) => {
  const sample = parseSample({
    ...Object.fromEntries(METRIC_FIELDS.map((field) => [field, 1])),
    ts: 1,
    diagnostics: {
      devices: {},
      stack_stalls: {
        source,
        categories: { fsync: 2, direct_io: 3, writeback: 4, journal: 5 },
        cgroups: [{ id: "42", name: "job.scope", categories: { journal: 5 } }],
      },
    },
  });
  const stalls = sample.diagnostics?.stackStalls;
  expect(stalls).toBeDefined();
  if (stalls === undefined) return;
  expect(stackStallReadout(stalls)).toEqual([
    `Attribution source · ${source}`,
    "Sampled D-state switch-outs per 5 s · fsync 2 · O_DIRECT 3 · writeback 4 · journal 5",
    "job.scope · journal 5",
  ]);
});
