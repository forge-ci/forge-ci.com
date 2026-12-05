// How many Playwright workers the machine can carry.
//
// Playwright sizes its worker pool from the CPUs it can see: half of them. A build
// container sees every CPU of its host and is given far fewer. The Render builder
// shows 48, so Playwright started 24 browsers there, and the suite ran about as
// fast as it does with 24 workers on six to eight CPUs. Every test was five or six
// times slower than on a developer machine. That broke the specs that depend on
// real time (#158, #164) and pushed long ones past their 30 s timeout (#173).
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";

/**
 * Workers never exceed this, because a builder's real share cannot always be read.
 * Six workers on four CPUs still time out; four leave room.
 */
export const MAX_WORKERS = 4;

type ReadFile = (path: string) => string | null;

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
}

/** CPU quota of this container's cgroup, in CPUs; `null` when there is none. */
export function cgroupCpuQuota(read: ReadFile = readText): number | null {
  // cgroup v2: "<quota> <period>", or "max <period>" for no quota.
  const [quota, period] = (read("/sys/fs/cgroup/cpu.max") ?? "").split(/\s+/).map(Number);
  if (quota !== undefined && period !== undefined && quota > 0 && period > 0) {
    return quota / period;
  }
  // cgroup v1: a quota of -1 means none.
  const v1Quota = Number(read("/sys/fs/cgroup/cpu/cpu.cfs_quota_us") ?? Number.NaN);
  const v1Period = Number(read("/sys/fs/cgroup/cpu/cpu.cfs_period_us") ?? Number.NaN);
  return v1Quota > 0 && v1Period > 0 ? v1Quota / v1Period : null;
}

export interface WorkerBudget {
  readonly workers: number;
  /** CPUs the process can see. */
  readonly visible: number;
  readonly quota: number | null;
}

/** Half of the CPUs this process may really use, as Playwright does, and at most `MAX_WORKERS`. */
export function workerBudget(
  visible: number = availableParallelism(),
  quota: number | null = cgroupCpuQuota(),
): WorkerBudget {
  const usable = quota === null ? visible : Math.min(visible, quota);
  return { workers: Math.max(1, Math.min(MAX_WORKERS, Math.floor(usable / 2))), visible, quota };
}
