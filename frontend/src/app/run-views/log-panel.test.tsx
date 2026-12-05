// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { logPanel } from "./log-panel";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setupRafQueue(): {
  readonly callbacks: FrameRequestCallback[];
  readonly flush: () => void;
  readonly cancelSpy: ReturnType<typeof vi.spyOn>;
} {
  const callbacks: FrameRequestCallback[] = [];
  let nextId = 0;
  const active = new Map<number, FrameRequestCallback>();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    nextId += 1;
    active.set(nextId, cb);
    callbacks.push(cb);
    return nextId;
  });
  const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    active.delete(id);
  });
  return {
    callbacks,
    cancelSpy,
    flush: (): void => {
      const entries = [...active.entries()];
      active.clear();
      for (const [, cb] of entries) cb(16);
    },
  };
}

describe("logPanel", () => {
  it("performs zero WRITE -> READ layout thrashing in draw() and never reads track.offsetHeight", () => {
    const raf = setupRafQueue();
    const parent = document.createElement("div");
    const panel = logPanel(parent, "Stored job logs", "No stored output yet.");

    const viewport = parent.querySelector<HTMLElement>('[data-log="viewport"]');
    const track = parent.querySelector<HTMLElement>('[data-log="track"]');
    const rows = parent.querySelector<HTMLElement>('[data-log="rows"]');
    if (viewport === null || track === null || rows === null) {
      throw new Error("Missing log panel DOM nodes");
    }

    const ops: ("READ" | "WRITE")[] = [];
    let offsetHeightReads = 0;
    let scrollTopValue = 0;

    Object.defineProperty(track, "offsetHeight", {
      configurable: true,
      get(): number {
        offsetHeightReads += 1;
        ops.push("READ");
        return 0;
      },
    });
    Object.defineProperty(viewport, "clientHeight", {
      configurable: true,
      get(): number {
        ops.push("READ");
        return 220;
      },
    });
    Object.defineProperty(viewport, "scrollTop", {
      configurable: true,
      get(): number {
        ops.push("READ");
        return scrollTopValue;
      },
      set(value: number): void {
        ops.push("WRITE");
        scrollTopValue = value;
      },
    });
    // React adds and removes the row nodes; each of those is a write.
    for (const method of ["appendChild", "insertBefore", "removeChild"] as const) {
      const original = rows[method].bind(rows) as (...nodes: Node[]) => Node;
      vi.spyOn(rows, method).mockImplementation((...nodes: Node[]) => {
        ops.push("WRITE");
        return original(...nodes);
      });
    }

    const assertNoWriteThenRead = (phase: string): void => {
      let sawWrite = false;
      for (const op of ops) {
        if (op === "WRITE") sawWrite = true;
        else if (sawWrite) {
          throw new Error(`Forced layout reflow (WRITE -> READ) during ${phase}: ${ops.join(",")}`);
        }
      }
      expect(offsetHeightReads).toBe(0);
      ops.length = 0;
    };

    // 1. Initial draw
    raf.flush();
    assertNoWriteThenRead("initial draw");

    // 2. Append lines while following
    panel.append(Array.from({ length: 100 }, (_, i) => `line ${String(i + 1)}\n`).join(""));
    raf.flush();
    assertNoWriteThenRead("append while following");
    expect(track.style.height).toBe("2200px");

    // 3. Scroll up (stops following) and append more lines
    scrollTopValue = 44;
    viewport.dispatchEvent(new Event("scroll"));
    ops.length = 0;
    panel.append("more 1\nmore 2\n");
    raf.flush();
    assertNoWriteThenRead("append while scrolled up");
    expect(track.style.height).toBe("2244px");

    panel.dispose();
  });

  it("caps retained lines at maxLines while preserving accurate line numbers", async () => {
    vi.useFakeTimers();
    const raf = setupRafQueue();
    const parent = document.createElement("div");
    const panel = logPanel(parent, "Live job logs", "Waiting", { maxLines: 50 });

    const viewport = parent.querySelector<HTMLElement>('[data-log="viewport"]');
    const track = parent.querySelector<HTMLElement>('[data-log="track"]');
    const rows = parent.querySelector<HTMLElement>('[data-log="rows"]');
    const search = parent.querySelector<HTMLInputElement>('input[type="search"]');
    const status = parent.querySelector<HTMLElement>('[role="status"]');
    if (
      viewport === null ||
      track === null ||
      rows === null ||
      search === null ||
      status === null
    ) {
      throw new Error("Missing log panel DOM nodes");
    }

    Object.defineProperty(viewport, "clientHeight", { configurable: true, get: () => 220 });
    panel.append(
      Array.from({ length: 120 }, (_, i) => `entry-${String(i + 1).padStart(4, "0")}\n`).join(""),
    );
    raf.flush();

    expect(track.style.height).toBe(`${String(50 * 22)}px`);
    expect(rows.textContent).toContain("120 entry-0120");

    // Dropped line should not match
    search.value = "entry-0010";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.runAllTimersAsync();
    expect(status.textContent).toBe("No matches");

    // Retained line should match
    search.value = "entry-0115";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.runAllTimersAsync();
    expect(status.textContent).toBe("Match 1 of 1");

    panel.dispose();
  });

  it("runs time-budgeted incremental search across async slices and aborts superseded queries", async () => {
    vi.useFakeTimers();
    const raf = setupRafQueue();
    const parent = document.createElement("div");
    const panel = logPanel(parent, "Stored job logs", "Empty", { scanBudgetMs: 6 });

    const viewport = parent.querySelector<HTMLElement>('[data-log="viewport"]');
    const search = parent.querySelector<HTMLInputElement>('input[type="search"]');
    const status = parent.querySelector<HTMLElement>('[role="status"]');
    const buttons = parent.querySelectorAll<HTMLButtonElement>("button");
    const prevBtn = buttons[0];
    const nextBtn = buttons[1];
    if (
      viewport === null ||
      search === null ||
      status === null ||
      prevBtn === undefined ||
      nextBtn === undefined
    ) {
      throw new Error("Missing controls");
    }

    Object.defineProperty(viewport, "clientHeight", { configurable: true, get: () => 220 });
    viewport.scrollTo = vi.fn();

    const lines = Array.from({ length: 400 }, (_, i) =>
      i === 5
        ? "needle alpha\n"
        : i === 395
          ? "needle beta\n"
          : i === 200
            ? "other target\n"
            : "ordinary line\n",
    ).join("");
    panel.append(lines);
    raf.flush();

    // Advance performance.now() by 4ms per call so each 64-line check exceeds the 6ms budget.
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => {
      now += 4;
      return now;
    });

    search.value = "needle";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(status.textContent).toBe("Searching…");
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(true);

    // First slice yields before scanning all 400 lines
    await vi.advanceTimersByTimeAsync(0);
    expect(status.textContent).toBe("Searching…");

    // Supersede mid-scan with a different query; previous scan aborts cleanly
    search.value = "other target";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(status.textContent).toBe("Searching…");

    await vi.runAllTimersAsync();
    expect(status.textContent).toBe("Match 1 of 1");
    expect(vi.getTimerCount()).toBe(0);

    // Search for "needle" to completion and navigate matches
    search.value = "needle";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.runAllTimersAsync();
    expect(status.textContent).toBe("Match 1 of 2");
    expect(nextBtn.disabled).toBe(false);

    nextBtn.click();
    expect(status.textContent).toBe("Match 2 of 2");
    prevBtn.click();
    expect(status.textContent).toBe("Match 1 of 2");

    panel.dispose();
  });

  it("cancels pending rAF, scan timers, and event listeners on dispose()", () => {
    vi.useFakeTimers();
    const raf = setupRafQueue();
    const parent = document.createElement("div");
    const panel = logPanel(parent, "Live job logs", "Waiting");

    const search = parent.querySelector<HTMLInputElement>('input[type="search"]');
    const viewport = parent.querySelector<HTMLElement>('[data-log="viewport"]');
    if (search === null || viewport === null) throw new Error("Missing log panel nodes");

    panel.append("alpha\nbeta\ngamma\n");
    search.value = "alpha";
    search.dispatchEvent(new Event("input", { bubbles: true }));

    expect(vi.getTimerCount()).toBeGreaterThan(0);

    panel.dispose();

    expect(raf.cancelSpy).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    const rafCountBefore = raf.callbacks.length;
    panel.append("after dispose\n");
    search.value = "beta";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    viewport.dispatchEvent(new Event("scroll"));

    expect(raf.callbacks).toHaveLength(rafCountBefore);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps following when an async scroll event fires after new lines arrive before the next draw", () => {
    const raf = setupRafQueue();
    const parent = document.createElement("div");
    const panel = logPanel(parent, "Stored job logs", "Empty");
    const viewport = parent.querySelector<HTMLElement>('[data-log="viewport"]');
    const rows = parent.querySelector<HTMLElement>('[data-log="rows"]');
    if (viewport === null || rows === null) throw new Error("Missing log panel nodes");

    let scrollTopValue = 0;
    Object.defineProperty(viewport, "clientHeight", { configurable: true, get: () => 220 });
    Object.defineProperty(viewport, "scrollTop", {
      configurable: true,
      get: () => scrollTopValue,
      set: (value: number) => {
        scrollTopValue = value;
      },
    });

    // Batch 1 draws and scrolls to bottom (100 * 22 - 220 = 1980).
    panel.append(Array.from({ length: 100 }, (_, i) => `line ${String(i + 1)}\n`).join(""));
    raf.flush();
    expect(scrollTopValue).toBe(1980);

    // Batch 2 arrives BEFORE the async scroll event from batch 1 fires.
    panel.append(Array.from({ length: 100 }, (_, i) => `line ${String(101 + i)}\n`).join(""));
    viewport.dispatchEvent(new Event("scroll"));
    raf.flush();

    expect(scrollTopValue).toBe(200 * 22 - 220);
    expect(rows.textContent).toContain("200 line 200");
    panel.dispose();
  });
});
