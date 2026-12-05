import { expect, test } from "vitest";

import { cgroupCpuQuota, MAX_WORKERS, workerBudget } from "./cpu-budget";

function files(contents: Record<string, string>): (path: string) => string | null {
  return (path) => contents[path] ?? null;
}

test("reads a cgroup v2 quota and treats `max` as none", () => {
  expect(cgroupCpuQuota(files({ "/sys/fs/cgroup/cpu.max": "400000 100000" }))).toBe(4);
  expect(cgroupCpuQuota(files({ "/sys/fs/cgroup/cpu.max": "150000 100000" }))).toBe(1.5);
  expect(cgroupCpuQuota(files({ "/sys/fs/cgroup/cpu.max": "max 100000" }))).toBeNull();
});

test("reads a cgroup v1 quota and treats -1 or a missing file as none", () => {
  const v1 = (quota: string): Record<string, string> => ({
    "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": quota,
    "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000",
  });
  expect(cgroupCpuQuota(files(v1("800000")))).toBe(8);
  expect(cgroupCpuQuota(files(v1("-1")))).toBeNull();
  expect(cgroupCpuQuota(files({}))).toBeNull();
});

test("workers are half of the usable CPUs, at least one and at most the cap", () => {
  // The Render builder: 48 CPUs in sight, no quota to read.
  expect(workerBudget(48, null).workers).toBe(MAX_WORKERS);
  expect(workerBudget(48, 4).workers).toBe(2);
  expect(workerBudget(6, null).workers).toBe(3);
  expect(workerBudget(16, null).workers).toBe(MAX_WORKERS);
  expect(workerBudget(16, 1.5).workers).toBe(1);
  expect(workerBudget(1, null).workers).toBe(1);
  // A quota above the visible CPUs cannot add any.
  expect(workerBudget(4, 32).workers).toBe(2);
});
