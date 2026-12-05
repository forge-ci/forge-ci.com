import type { Browser, Page } from "@playwright/test";

/** One task on the page's main thread; times in milliseconds. */
export interface MainThreadTask {
  /** CPU time the thread spent in the task. */
  readonly cpuMs: number;
  /** Time from the start of the task to its end, on the wall clock. */
  readonly wallMs: number;
}

const TRACE_CATEGORIES = ["__metadata", "toplevel", "disabled-by-default-devtools.timeline"];
const TASK_NAMES = new Set(["RunTask", "ThreadControllerImpl::RunTask"]);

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

/**
 * The longest task that renderer main threads run during `action`.
 *
 * A page is responsive when no single task holds its main thread for long. Timer drift on the
 * wall clock measures that only on an idle machine: when other processes use the CPUs, a
 * timer is late although the page yields. The trace reports the CPU time of every task, which
 * the page alone decides.
 */
export async function longestMainThreadTask(
  browser: Browser,
  page: Page,
  action: () => Promise<void>,
): Promise<MainThreadTask> {
  await browser.startTracing(page, { categories: TRACE_CATEGORIES });
  let trace: Buffer;
  try {
    await action();
  } finally {
    trace = await browser.stopTracing();
  }
  const events = traceEvents(trace);
  const mainThreads = new Set(
    events
      .filter(
        (event) =>
          field(event, "name") === "thread_name" &&
          field(field(event, "args"), "name") === "CrRendererMain",
      )
      .map(threadKey),
  );
  let longest: MainThreadTask | null = null;
  for (const event of events) {
    const name = field(event, "name");
    if (field(event, "ph") !== "X" || typeof name !== "string" || !TASK_NAMES.has(name)) continue;
    if (!mainThreads.has(threadKey(event))) continue;
    const cpu = numberField(event, "tdur");
    const wall = numberField(event, "dur");
    if (cpu === null || wall === null) continue;
    if (longest === null || cpu / 1000 > longest.cpuMs) {
      longest = { cpuMs: cpu / 1000, wallMs: wall / 1000 };
    }
  }
  if (longest === null) throw new Error("The trace holds no main-thread task with a CPU time");
  return longest;
}
