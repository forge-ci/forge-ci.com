// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AsyncLoop,
  FrameCoalescer,
  ManagedEventSource,
  SingleFlightTask,
  fetchWithTimeout,
  runChunked,
  yieldToMain,
} from "./async-runtime";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("yieldToMain & runChunked", () => {
  it("yields cooperatively and aborts cleanly mid-chunk", async () => {
    const controller = new AbortController();
    const visited: number[] = [];
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => {
      now += 10;
      return now;
    });

    const completed = await runChunked(
      [1, 2, 3, 4],
      (item) => {
        visited.push(item);
        if (item === 2) controller.abort();
      },
      { budgetMs: 8, signal: controller.signal },
    );

    expect(completed).toBe(false);
    expect(visited).toEqual([1, 2]);
  });

  it("short-circuits yieldToMain when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await yieldToMain(controller.signal);
    expect(controller.signal.aborted).toBe(true);
  });
});

describe("FrameCoalescer", () => {
  it("coalesces multiple schedule calls into one rAF and cancels on dispose", () => {
    const callbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      callbacks.push(cb);
      return callbacks.length;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const coalescer = new FrameCoalescer();
    const first = vi.fn();
    const second = vi.fn();
    coalescer.schedule(first);
    coalescer.schedule(second);
    expect(callbacks).toHaveLength(1);

    callbacks[0]?.(16);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);

    coalescer.schedule(first);
    coalescer.dispose();
    expect(cancelSpy).toHaveBeenCalledWith(2);
  });
});

describe("fetchWithTimeout", () => {
  it("aborts a stalled fetch when timeout elapses", async () => {
    vi.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          capturedSignal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }),
    );

    const pending = fetchWithTimeout("/api/test", undefined, 500);
    const caught = pending.catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(500);
    const error = await caught;
    expect(capturedSignal?.aborted).toBe(true);
    expect(error).toBeInstanceOf(DOMException);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("SingleFlightTask", () => {
  it("aborts previous in-flight task by default and drops overlapping calls in drop-if-running mode", async () => {
    const task = new SingleFlightTask<string>();
    const signals: AbortSignal[] = [];

    const first = task.run(async (signal) => {
      signals.push(signal);
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          resolve();
        });
      });
      return "first";
    });
    expect(task.isRunning()).toBe(true);

    const dropped = await task.run(() => Promise.resolve("dropped"), "drop-if-running");
    expect(dropped).toBeUndefined();

    const second = task.run((signal) => {
      signals.push(signal);
      return Promise.resolve("second");
    }, "abort-previous");

    expect(signals[0]?.aborted).toBe(true);
    expect(await second).toBe("second");
    expect(await first).toBe("first");
    expect(task.isRunning()).toBe(false);
  });
});

describe("AsyncLoop", () => {
  it("skips hidden ticks, aborts in-flight run on hide, and leaves zero timers after dispose", async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: (): DocumentVisibilityState => visibility,
    });

    const signals: AbortSignal[] = [];
    const loop = new AsyncLoop({
      intervalMs: 1000,
      immediate: true,
      run: async (signal): Promise<void> => {
        signals.push(signal);
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            resolve();
          });
        });
      },
    });

    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(signals[0]?.aborted).toBe(true);

    await vi.advanceTimersByTimeAsync(5000);
    expect(signals).toHaveLength(1);

    loop.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("ManagedEventSource", () => {
  it("maintains a single instance across reconnects and closes cleanly on pagehide/dispose", async () => {
    vi.useFakeTimers();
    const instances: { readonly close: ReturnType<typeof vi.fn>; emit: (t: string) => void }[] = [];
    class FakeEventSource extends EventTarget {
      readonly close = vi.fn();
      constructor() {
        super();
        instances.push({
          close: this.close,
          emit: (t: string): void => {
            this.dispatchEvent(new Event(t));
          },
        });
      }
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    const onOpen = vi.fn();
    const managed = new ManagedEventSource({ url: "/api/stream", onOpen });
    managed.connect();
    expect(instances).toHaveLength(1);
    instances[0]?.emit("open");
    expect(onOpen).toHaveBeenCalledTimes(1);

    // Overlapping reconnect calls coalesce to a single new EventSource.
    managed.reconnect(500);
    managed.reconnect(500);
    expect(instances[0]?.close).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(instances).toHaveLength(2);

    window.dispatchEvent(new Event("pagehide"));
    expect(instances[1]?.close).toHaveBeenCalledTimes(1);

    managed.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
