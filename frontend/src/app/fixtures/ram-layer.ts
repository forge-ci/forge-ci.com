// A made-up `/api/ram-layer` answer for tests: no real host sends these numbers.
import type { components } from "../../generated/api-types";

type Summary = components["schemas"]["RamLayerSummary"];
type Part = components["schemas"]["RamLayer"];
type Job = components["schemas"]["RamLayerJobView"];

const GB = 1_000_000_000;
export const RAM_NOW = 1_800_000_000;

const unknownPart: Part = {
  state: null,
  bypass_reason: null,
  granted_bytes: null,
  used_bytes: null,
  peak_bytes: null,
  spilled_bytes: null,
  spill_target: null,
};

const inRam: Part = {
  state: "in_ram",
  bypass_reason: null,
  granted_bytes: 8 * GB,
  used_bytes: 6.1 * GB,
  peak_bytes: 6.5 * GB,
  spilled_bytes: 0,
  spill_target: "none",
};

function job(key: string, name: string, total: Part, extra: Partial<Job> = {}): Job {
  return {
    host: "dell-fsx3mn2",
    current: true,
    key,
    job_id: null,
    repo: "example-org/widgets",
    run_id: 1,
    attempt: 1,
    job_name: name,
    runner: key,
    started_at: RAM_NOW - 600,
    ended_at: null,
    total,
    build: null,
    home: null,
    repo_cache: null,
    ram_had_room: true,
    first_spill_at: null,
    ssd_written_bytes: 0.4 * GB,
    hdd_written_bytes: 0,
    ...extra,
  };
}

export const ramLayerSummary: Summary = {
  now: RAM_NOW,
  hosts: [
    {
      host: "dell-fsx3mn2",
      label: "Dell FSX3MN2",
      reporting: true,
      observed_at: RAM_NOW - 3,
      counts: { in_ram: 1, near_full: 1, spilling: 1, bypassed: 1, unknown: 1 },
      bypassed_jobs_today: 1,
      bypassed_with_room_jobs_today: 1,
      builds_waiting_for_ram: 3,
      ssd_written_today_bytes: 420 * GB,
      ssd_life_used_pct: 9.5,
      omitted_jobs: 0,
      days: [
        { day_started_at: RAM_NOW - 86_400, ssd_written_bytes: 3100 * GB, ssd_life_used_pct: 9.3 },
        { day_started_at: RAM_NOW, ssd_written_bytes: 420 * GB, ssd_life_used_pct: 9.5 },
      ],
    },
    {
      host: "dell-jw22zc3",
      label: "Dell JW22ZC3",
      reporting: false,
      observed_at: null,
      counts: null,
      bypassed_jobs_today: null,
      bypassed_with_room_jobs_today: null,
      builds_waiting_for_ram: null,
      ssd_written_today_bytes: null,
      ssd_life_used_pct: null,
      omitted_jobs: 0,
      days: [],
    },
  ],
  jobs: [
    job("in-ram", "unit tests", inRam, { build: inRam }),
    job("near-full", "lint", {
      ...inRam,
      state: "near_full",
      used_bytes: 7.6 * GB,
      peak_bytes: 7.6 * GB,
    }),
    job(
      "spilling",
      "release build of a repository with a very long name",
      {
        ...inRam,
        state: "spilling",
        used_bytes: 8 * GB,
        peak_bytes: 8 * GB,
        spilled_bytes: 2.5 * GB,
        spill_target: "hdd",
      },
      { repo: "example-org/a-rather-long-repository-name-for-narrow-screens" },
    ),
    job("bypassed", "integration", {
      ...unknownPart,
      state: "bypassed",
      bypass_reason: "placer-bound",
    }),
    job("unknown", "docs", unknownPart, { ssd_written_bytes: null, hdd_written_bytes: null }),
  ],
  repos: [
    {
      repo: "example-org/widgets",
      jobs: 5,
      typical_peak_bytes: 7 * GB,
      spilled_jobs: 1,
      spill_known_jobs: 3,
    },
    {
      repo: "example-org/unmeasured",
      jobs: 1,
      typical_peak_bytes: null,
      spilled_jobs: 0,
      spill_known_jobs: 0,
    },
  ],
  alerts: [
    { kind: "skipped_with_room", host: "dell-fsx3mn2", jobs: 1, since: null },
    { kind: "spilling", host: "dell-fsx3mn2", jobs: 1, since: RAM_NOW - 400 },
    { kind: "hdd_spill", host: "dell-fsx3mn2", jobs: 1, since: null },
  ],
};
