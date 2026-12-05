import type { Browser, Page } from "@playwright/test";

/** What a page cost to run, in CPU time. All values are milliseconds. */
export interface PageWork {
  /** CPU time of all tasks on all threads of the page's renderer processes. */
  readonly cpuMs: number;
  /** CPU time of the longest single task on a renderer main thread. */
  readonly longestTaskMs: number;
  /** How long that task took on the wall clock. */
  readonly longestTaskWallMs: number;
}

const TRACE_CATEGORIES = ["__metadata", "toplevel", "disabled-by-default-devtools.timeline"];
const TASK_NAMES = new Set(["RunTask", "ThreadControllerImpl::RunTask", "ThreadPool_RunTask"]);
const MAIN_THREAD = "CrRendererMain";

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (Reflect.get(value, key) as unknown) : null;
}

function numberField(value: unknown, key: string): number | null {
  const found = field(value, key);
  return typeof found === "number" ? found : null;
}

function threadKey(event: unknown): string {
  return `${String(field(event, "pid"))}:${String(field(event, "tid"))}`;
}

function traceEvents(trace: Buffer): readonly unknown[] {
  const parsed: unknown = JSON.parse(trace.toString("utf8"));
  const events = Array.isArray(parsed) ? (parsed as unknown) : field(parsed, "traceEvents");
  return Array.isArray(events) ? (events as readonly unknown[]) : [];
}

function summarize(events: readonly unknown[]): PageWork {
  const mainThreads = events.filter(
    (event) =>
      field(event, "name") === "thread_name" && field(field(event, "args"), "name") === MAIN_THREAD,
  );
  const mainThreadKeys = new Set(mainThreads.map(threadKey));
  const rendererPids = new Set(mainThreads.map((event) => field(event, "pid")));
  let cpuMs = 0;
  let longestTaskMs = -1;
  let longestTaskWallMs = 0;
  for (const event of events) {
    const name = field(event, "name");
    if (field(event, "ph") !== "X" || typeof name !== "string" || !TASK_NAMES.has(name)) continue;
    if (!rendererPids.has(field(event, "pid"))) continue;
    const cpu = numberField(event, "tdur");
    const wall = numberField(event, "dur");
    if (cpu === null || wall === null) continue;
    cpuMs += cpu / 1000;
    if (mainThreadKeys.has(threadKey(event)) && cpu / 1000 > longestTaskMs) {
      longestTaskMs = cpu / 1000;
      longestTaskWallMs = wall / 1000;
    }
  }
  if (longestTaskMs < 0) throw new Error("The trace holds no main-thread task with a CPU time");
  return { cpuMs, longestTaskMs, longestTaskWallMs };
}

/**
 * Measure the work the page does during `action` in CPU time, from a Chromium trace.
 *
 * Specs run next to many other browsers on builders that other builds share, so time on the
 * wall clock measures the machine: the same page takes several times longer there. The CPU
 * time of the page's tasks depends on the page alone. Use it for every "fast enough" or
 * "stays responsive" check.
 */
export async function measurePageWork(
  browser: Browser,
  page: Page,
  action: () => Promise<void>,
): Promise<PageWork> {
  await browser.startTracing(page, { categories: TRACE_CATEGORIES });
  let trace: Buffer;
  try {
    await action();
  } finally {
    trace = await browser.stopTracing();
  }
  return summarize(traceEvents(trace));
}
