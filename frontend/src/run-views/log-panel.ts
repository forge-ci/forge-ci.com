import { FrameCoalescer, yieldToMain, type DisposableHandle } from "../async-runtime";
import { element } from "./views";

const rowHeight = 22;
const maxScrollHeight = 8_000_000;
const scanCheckStride = 64;

export const MAX_LOG_LINES = 1_200_000;
export const LOG_SCAN_BUDGET_MS = 6;

export interface LogPanelOptions {
  readonly maxLines?: number;
  readonly scanBudgetMs?: number;
}

export interface LogPanel extends DisposableHandle {
  readonly append: (text: string) => void;
  readonly dispose: () => void;
}

function trackHeightFor(lineCount: number): number {
  return Math.min(maxScrollHeight, lineCount * rowHeight);
}

function physicalRangeFor(lineCount: number, viewportHeight: number): number {
  return Math.max(0, trackHeightFor(lineCount) - viewportHeight);
}

function logicalRangeFor(lineCount: number, viewportHeight: number): number {
  return Math.max(0, lineCount * rowHeight - viewportHeight);
}

export function logPanel(
  parent: HTMLElement,
  title: string,
  empty: string,
  options?: LogPanelOptions,
): LogPanel {
  const maxLines = Math.max(1, options?.maxLines ?? MAX_LOG_LINES);
  const scanBudgetMs = Math.max(1, options?.scanBudgetMs ?? LOG_SCAN_BUDGET_MS);

  const heading = element("h2", title);
  heading.id = title.toLowerCase().replaceAll(" ", "-");
  const search = element("input");
  search.type = "search";
  search.id = `${heading.id}-search`;
  const label = element("label", `Search ${title.toLowerCase()}`);
  label.htmlFor = search.id;
  const controls = element("div");
  controls.className = "log-search";
  controls.setAttribute("role", "group");
  controls.setAttribute("aria-label", `Search ${title.toLowerCase()}`);
  const previous = element("button", "Previous match");
  const next = element("button", "Next match");
  const status = element("span");
  status.setAttribute("role", "status");
  controls.append(label, search, previous, next, status);

  const viewport = element("div");
  viewport.className = "log-viewport";
  viewport.tabIndex = 0;
  viewport.setAttribute("role", "region");
  viewport.setAttribute("aria-labelledby", heading.id);
  const track = element("div");
  track.className = "log-track";
  const rows = element("div");
  rows.className = "log-rows";
  track.append(rows);
  viewport.append(track);
  parent.append(heading, controls, viewport);

  const lines: string[] = [];
  let head = 0;
  let droppedLines = 0;
  let partial = "";
  let following = true;
  let renderedCount = 0;
  let lastTrackHeight = -1;
  let query = "";
  let scanned = 0;
  let matches: number[] = [];
  let selected = -1;
  let scanGeneration = 0;
  let scanning = false;
  let scanController: AbortController | null = null;
  let disposed = false;

  const drawCoalescer = new FrameCoalescer();

  const count = (): number => lines.length - head + Number(partial !== "");
  const lineAt = (index: number): string => lines[head + index] ?? partial;

  function draw(): void {
    if (disposed) return;

    // Phase 1: READ all layout metrics before any DOM writes.
    const viewportHeight = viewport.clientHeight;
    const currentScrollTop = viewport.scrollTop;

    // Phase 2: Pure math and detached DOM construction (zero layout reads/writes).
    const total = count();
    const prevPhysicalRange = physicalRangeFor(renderedCount, viewportHeight);
    const prevLogicalRange = logicalRangeFor(renderedCount, viewportHeight);
    const previousTop = (currentScrollTop / (prevPhysicalRange || 1)) * prevLogicalRange;

    const resized = renderedCount !== total;
    renderedCount = total;

    const nextTrackHeight = trackHeightFor(total);
    const nextPhysicalRange = Math.max(0, nextTrackHeight - viewportHeight);
    const nextLogicalRange = logicalRangeFor(total, viewportHeight);

    let targetScrollTop = currentScrollTop;
    let needsScrollWrite = false;
    if (following && resized) {
      targetScrollTop = nextPhysicalRange;
      needsScrollWrite = true;
    } else if (resized) {
      targetScrollTop = (previousTop * nextPhysicalRange) / (nextLogicalRange || 1);
      needsScrollWrite = true;
    }
    targetScrollTop = Math.max(0, Math.min(nextPhysicalRange, targetScrollTop));

    const top = (targetScrollTop / (nextPhysicalRange || 1)) * nextLogicalRange;
    const first = Math.floor(top / rowHeight);
    const visible = Math.ceil(viewportHeight / rowHeight) + 1;
    const output = document.createDocumentFragment();
    for (let i = first; i < Math.min(total, first + visible); i++) {
      const row = element("div", `${String(i + 1 + droppedLines)} ${lineAt(i)}`);
      if (matches[selected] === i) row.className = "log-match";
      output.append(row);
    }
    if (total === 0) output.append(element("div", empty));

    // Phase 3: WRITE only (zero layout reads after first write).
    if (lastTrackHeight !== nextTrackHeight) {
      track.style.height = `${String(nextTrackHeight)}px`;
      lastTrackHeight = nextTrackHeight;
    }
    if (needsScrollWrite) {
      viewport.scrollTop = targetScrollTop;
    }
    rows.style.top = `${String(targetScrollTop - (top % rowHeight))}px`;
    rows.replaceChildren(output);
  }

  function scheduleDraw(): void {
    if (!disposed) drawCoalescer.schedule(draw);
  }

  function updateStatus(): void {
    previous.disabled = matches.length < 2 || scanning;
    next.disabled = previous.disabled;
    status.textContent =
      query === ""
        ? ""
        : scanning
          ? "Searching…"
          : selected < 0
            ? "No matches"
            : `Match ${String(selected + 1)} of ${String(matches.length)}`;
  }

  // A scaled scrollbar keeps the track below browser layout height limits.
  function scrollTo(top: number, viewportHeight: number): void {
    const total = count();
    const nextTrackHeight = trackHeightFor(total);
    const pRange = Math.max(0, nextTrackHeight - viewportHeight);
    const lRange = logicalRangeFor(total, viewportHeight);
    const clampedTop = Math.max(0, Math.min(lRange, top));
    const physicalTop = (clampedTop * pRange) / (lRange || 1);
    if (lastTrackHeight !== nextTrackHeight) {
      track.style.height = `${String(nextTrackHeight)}px`;
      lastTrackHeight = nextTrackHeight;
      renderedCount = total;
    }
    viewport.scrollTo({
      top: physicalTop,
      behavior: "instant",
    });
  }

  function jump(index: number): void {
    const line = matches[index];
    if (line === undefined) return;
    selected = index;
    following = false;
    const viewportHeight = viewport.clientHeight;
    scrollTo((line + 0.5) * rowHeight - viewportHeight / 2, viewportHeight);
    updateStatus();
    scheduleDraw();
  }

  function cancelScan(): void {
    scanGeneration += 1;
    scanController?.abort();
    scanController = null;
    scanning = false;
  }

  async function runScan(generation: number, controller: AbortController): Promise<void> {
    try {
      await yieldToMain(controller.signal);
      while (!disposed && !controller.signal.aborted && generation === scanGeneration) {
        const total = count();
        if (scanned >= total) break;
        const sliceStart = performance.now();
        let sinceCheck = 0;
        while (scanned < total) {
          if (lineAt(scanned).toLowerCase().includes(query)) matches.push(scanned);
          scanned += 1;
          sinceCheck += 1;
          if (sinceCheck >= scanCheckStride) {
            sinceCheck = 0;
            if (performance.now() - sliceStart >= scanBudgetMs) break;
          }
        }
        if (scanned < count()) {
          await yieldToMain(controller.signal);
        }
      }
    } finally {
      if (scanController === controller) {
        scanController = null;
      }
      if (generation === scanGeneration) {
        scanning = false;
        if (!disposed && !controller.signal.aborted) {
          if (selected < 0 && matches.length > 0) jump(0);
          updateStatus();
        }
      }
    }
  }

  function scheduleScan(): void {
    if (disposed) return;
    if (query !== "" && !scanning && scanned < count()) {
      scanning = true;
      scanGeneration += 1;
      const myGen = scanGeneration;
      const controller = new AbortController();
      scanController = controller;
      updateStatus();
      void runScan(myGen, controller);
      return;
    }
    updateStatus();
  }

  const onSearchInput = (): void => {
    if (disposed) return;
    cancelScan();
    query = search.value.toLowerCase();
    scanned = 0;
    matches = [];
    selected = -1;
    scheduleScan();
    scheduleDraw();
  };

  const onPreviousClick = (): void => {
    if (disposed || matches.length === 0) return;
    jump((selected - 1 + matches.length) % matches.length);
  };

  const onNextClick = (): void => {
    if (disposed || matches.length === 0) return;
    jump((selected + 1) % matches.length);
  };

  const onViewportScroll = (): void => {
    if (disposed) return;
    // Compare against the track height actually rendered into the DOM (`renderedCount`),
    // not newly appended unrendered lines, so async scroll events fired after a
    // programmatic bottom scroll don't falsely cancel tail-following mid-stream.
    const pRange = physicalRangeFor(renderedCount, viewport.clientHeight);
    following = pRange - viewport.scrollTop < 2;
    scheduleDraw();
  };

  search.addEventListener("input", onSearchInput);
  previous.addEventListener("click", onPreviousClick);
  next.addEventListener("click", onNextClick);
  viewport.addEventListener("scroll", onViewportScroll);
  scheduleDraw();
  updateStatus();

  const append = (text: string): void => {
    if (disposed || text === "") return;
    if (partial !== "" && scanned > lines.length - head) {
      scanned = lines.length - head;
      if (matches.at(-1) === scanned) matches.pop();
      if (selected >= matches.length) selected = -1;
    }
    const batch = (partial + text).split("\n");
    partial = batch.pop() ?? "";
    for (const line of batch) lines.push(line.replace(/\r$/, ""));
    const retained = lines.length - head;
    if (retained > maxLines) {
      const overflow = retained - maxLines;
      head += overflow;
      droppedLines += overflow;
      scanned = Math.max(0, scanned - overflow);
      if (matches.length > 0) {
        const selectedLine = selected >= 0 ? matches[selected] : undefined;
        const nextMatches: number[] = [];
        let nextSelected = -1;
        for (const matchLine of matches) {
          const shifted = matchLine - overflow;
          if (shifted >= 0) {
            if (selectedLine !== undefined && matchLine === selectedLine) {
              nextSelected = nextMatches.length;
            }
            nextMatches.push(shifted);
          }
        }
        matches = nextMatches;
        selected = nextSelected;
      }
      const compactThreshold = Math.min(100_000, Math.max(16, Math.floor(maxLines / 4)));
      if (head >= compactThreshold) {
        lines.splice(0, head);
        head = 0;
      }
    }
    scheduleDraw();
    scheduleScan();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    drawCoalescer.dispose();
    cancelScan();
    search.removeEventListener("input", onSearchInput);
    previous.removeEventListener("click", onPreviousClick);
    next.removeEventListener("click", onNextClick);
    viewport.removeEventListener("scroll", onViewportScroll);
  };

  return { append, dispose };
}
