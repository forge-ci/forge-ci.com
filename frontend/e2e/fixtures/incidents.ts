import type { Envelope } from "../../src/vendor/forge-events/types";

const context = {
  v: 1,
  source: "incident-replay",
  org: "forge-ci",
  ts: "2026-11-28T12:00:00Z",
};

type Payload = Envelope extends infer Event
  ? Event extends Envelope
    ? Pick<Event, "kind" | "data" | "host" | "job_id" | "scope">
    : never
  : never;

export function event(id: number, payload: Payload): Envelope {
  return { ...context, id: String(id).padStart(26, "0"), ...payload };
}

// Reconstructed from forge-node/tests/simulator_test.py pre-fix scenarios.
export const incidents = [
  {
    name: "standing runner imbalance",
    view: "/tests/7/8",
    expected: "Runner assigned: dell-fsx3mn2 standing runner",
    events: [
      event(1, {
        kind: "job.assigned",
        job_id: 8,
        data: { runner: "dell-fsx3mn2 standing runner" },
      }),
    ],
  },
  {
    name: "/run override crash loop",
    view: "",
    expected: "dell-fsx3mn2: down · Dispatcher crash loop after /run override",
    events: [
      event(1, {
        kind: "node.health",
        host: "dell-fsx3mn2",
        data: { status: "down", detail: "Dispatcher crash loop after /run override" },
      }),
    ],
  },
  {
    name: "unbounded hold",
    view: "",
    expected:
      "dell-jw22zc3: Hold on · Cache usage stayed above the 85% release threshold · No expiry",
    events: [
      event(1, {
        kind: "hold.on",
        host: "dell-jw22zc3",
        scope: "obs-rust",
        data: { reason: "Cache usage stayed above the 85% release threshold" },
      }),
    ],
  },
  {
    name: "silent hosted routing",
    view: "/tests/7/8",
    expected: "Routing: hosted · Both Dell obs-rust lanes held for memory pressure",
    events: [
      event(1, {
        kind: "route.decision",
        job_id: 8,
        data: { pool: "hosted", reason: "Both Dell obs-rust lanes held for memory pressure" },
      }),
    ],
  },
];
