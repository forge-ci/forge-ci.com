/**
 * Cooperative, single-flight, abortable async runtime primitives for the
 * dashboard and Run Explorer frontends.
 *
 * Centralizes yielding, animation-frame coalescing, request timeouts, periodic
 * loops, and EventSource lifecycles so UI modules never hold the main thread
 * across large bursts, stack overlapping fetches, or leak background timers.
 */

export interface DisposableHandle {
  dispose(): void;
}

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function getSchedulerYield(): (() => Promise<void>) | null {
  const candidate = Reflect.get(globalThis, "scheduler") as unknown;
  if (typeof candidate !== "object" || candidate === null) return null;
  const yieldFn = Reflect.get(candidate, "yield") as unknown;
  if (typeof yieldFn !== "function") return null;
  return () => Promise.resolve(Reflect.apply(yieldFn, candidate, [])).then(() => undefined);
}

/**
 * Cooperatively yields control back to the browser event loop so input events,
 * paint frames, and abort signals stay responsive during large batches.
 */
export async function yieldToMain(signal?: AbortSignal): Promise<void> {
  if (isAborted(signal)) return;
  const nativeYield = getSchedulerYield();
  if (nativeYield !== null && signal === undefined) {
    await nativeYield();
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = window.setTimeout(done, 0);
    signal?.addEventListener("abort", done, { once: true });
    if (nativeYield !== null) {
      void nativeYield().then(done, done);
    }
  });
}

export interface RunChunkedOptions {
  readonly budgetMs?: number;
  readonly minBatch?: number;
  readonly signal?: AbortSignal;
}

/**
 * Iterates `items` in time-sliced chunks, yielding to the main thread whenever
 * a synchronous slice exceeds `budgetMs` (default 8ms). Returns `false` if
 * aborted before completion.
 */
export async function runChunked<T>(
  items: readonly T[],
  fn: (item: T, index: number) => void,
  options?: RunChunkedOptions,
): Promise<boolean> {
  const budgetMs = options?.budgetMs ?? 8;
  const minBatch = Math.max(1, options?.minBatch ?? 1);
  const signal = options?.signal;
  let sliceStart = performance.now();
  let sinceYield = 0;

  for (let i = 0; i < items.length; i += 1) {
    if (isAborted(signal)) return false;
    const item = items[i];
    if (item !== undefined) fn(item, i);
    sinceYield += 1;
    if (
      sinceYield >= minBatch &&
      i + 1 < items.length &&
      performance.now() - sliceStart >= budgetMs
    ) {
      await yieldToMain(signal);
      if (isAborted(signal)) return false;
      sliceStart = performance.now();
      sinceYield = 0;
    }
  }
  return !isAborted(signal);
}

/**
 * Coalesces rapid triggers into a single pending `requestAnimationFrame`
 * callback so layout reads/writes and redraws happen at most once per frame.
 */
export class FrameCoalescer implements DisposableHandle {
  private rafId: number | null = null;
  private pending: (() => void) | null = null;
  private disposed = false;

  schedule(fn: () => void): void {
    if (this.disposed) return;
    this.pending = fn;
    if (this.rafId !== null) return;
    this.rafId = window.requestAnimationFrame(() => {
      this.rafId = null;
      const task = this.pending;
      this.pending = null;
      if (!this.disposed && task !== null) task();
    });
  }

  cancel(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.pending = null;
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }
}

export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

/**
 * Executes `fetch()` with a mandatory composed `AbortController` + timeout so
 * no network call can hang indefinitely and latch an in-flight guard.
 */
export async function fetchWithTimeout(
  url: string,
  init?: RequestInit,
  timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const upstream = init?.signal;
  if (upstream?.aborted === true) {
    controller.abort(upstream.reason);
  }
  const onUpstreamAbort = (): void => {
    controller.abort(upstream?.reason);
  };
  upstream?.addEventListener("abort", onUpstreamAbort, { once: true });
  const timer = window.setTimeout(() => {
    controller.abort(
      new DOMException(`Request timed out after ${String(timeoutMs)}ms`, "AbortError"),
    );
  }, timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
    upstream?.removeEventListener("abort", onUpstreamAbort);
  }
}

export type SingleFlightMode = "abort-previous" | "drop-if-running";

/**
 * Ensures at most one execution of an async workflow is active at a time,
 * preventing out-of-order responses from clobbering newer state.
 */
export class SingleFlightTask<T = void> implements DisposableHandle {
  private controller: AbortController | null = null;
  private epoch = 0;

  isRunning(): boolean {
    return this.controller !== null;
  }

  abort(): void {
    this.epoch += 1;
    this.controller?.abort();
    this.controller = null;
  }

  dispose(): void {
    this.abort();
  }

  async run(
    task: (signal: AbortSignal) => Promise<T>,
    mode: SingleFlightMode = "abort-previous",
  ): Promise<T | undefined> {
    if (this.controller !== null) {
      if (mode === "drop-if-running") return undefined;
      this.controller.abort();
    }
    const next = new AbortController();
    const myEpoch = this.epoch + 1;
    this.epoch = myEpoch;
    this.controller = next;
    try {
      return await task(next.signal);
    } finally {
      if (this.epoch === myEpoch && this.controller === next) {
        this.controller = null;
      }
    }
  }
}

export interface AsyncLoopOptions {
  readonly intervalMs: number;
  readonly run: (signal: AbortSignal) => Promise<void> | void;
  readonly isVisible?: () => boolean;
  readonly isPaused?: () => boolean;
  readonly immediate?: boolean;
  readonly abortOnHide?: boolean;
  readonly onError?: (error: unknown) => void;
}

/**
 * Visibility-aware, single-flight, disposable periodic async loop.
 * Replaces raw `setInterval` timers across the dashboard.
 */
export class AsyncLoop implements DisposableHandle {
  private readonly options: AsyncLoopOptions;
  private readonly task = new SingleFlightTask();
  private readonly timerId: number;
  private disposed = false;

  constructor(options: AsyncLoopOptions) {
    this.options = options;
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    this.timerId = window.setInterval(() => {
      this.trigger({ abortInFlight: false, ignorePause: false });
    }, options.intervalMs);
    if (options.immediate === true) {
      this.trigger({ abortInFlight: false, ignorePause: false });
    }
  }

  private canRun(ignorePause: boolean): boolean {
    if (this.disposed) return false;
    const visible = this.options.isVisible?.() ?? document.visibilityState === "visible";
    if (!visible) return false;
    if (!ignorePause && this.options.isPaused?.() === true) return false;
    return true;
  }

  private readonly onVisibilityChange = (): void => {
    if (this.disposed) return;
    const visible = this.options.isVisible?.() ?? document.visibilityState === "visible";
    if (!visible && this.options.abortOnHide !== false) {
      this.task.abort();
    }
  };

  trigger(opts?: { readonly abortInFlight?: boolean; readonly ignorePause?: boolean }): void {
    const ignorePause = opts?.ignorePause ?? false;
    if (!this.canRun(ignorePause)) return;
    const mode: SingleFlightMode =
      opts?.abortInFlight === true ? "abort-previous" : "drop-if-running";
    void this.task
      .run(async (signal) => {
        await this.options.run(signal);
      }, mode)
      .catch((error: unknown) => {
        if (!this.disposed) this.options.onError?.(error);
      });
  }

  abort(): void {
    this.task.abort();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.clearInterval(this.timerId);
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.task.dispose();
  }
}

export interface ManagedEventSourceOptions {
  readonly url: string;
  readonly onOpen?: () => void;
  readonly onError?: () => void;
  readonly listeners?: Readonly<Record<string, (data: string, lastEventId: string) => void>>;
}

/**
 * Single-instance EventSource lifecycle manager with abortable reconnect
 * scheduling and automatic teardown on `pagehide`.
 */
export class ManagedEventSource implements DisposableHandle {
  private readonly options: ManagedEventSourceOptions;
  private source: EventSource | null = null;
  private reconnectTimer: number | undefined;
  private disposed = false;

  constructor(options: ManagedEventSourceOptions) {
    this.options = options;
    window.addEventListener("pagehide", this.onPageHide);
  }

  private readonly onPageHide = (): void => {
    this.close();
  };

  connect(): void {
    if (this.disposed) return;
    this.close();
    const next = new EventSource(this.options.url);
    this.source = next;
    next.addEventListener("open", () => {
      if (this.source === next && !this.disposed) this.options.onOpen?.();
    });
    next.addEventListener("error", () => {
      if (this.source === next && !this.disposed) this.options.onError?.();
    });
    for (const [type, handler] of Object.entries(this.options.listeners ?? {})) {
      next.addEventListener(type, (event) => {
        if (
          this.source === next &&
          !this.disposed &&
          event instanceof MessageEvent &&
          typeof event.data === "string"
        ) {
          handler(event.data, event.lastEventId);
        }
      });
    }
  }

  reconnect(delayMs: number): void {
    if (this.disposed) return;
    this.close();
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delayMs);
  }

  close(): void {
    window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.source !== null) {
      this.source.close();
      this.source = null;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.removeEventListener("pagehide", this.onPageHide);
    this.close();
  }
}
