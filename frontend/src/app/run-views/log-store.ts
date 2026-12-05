// The lines of a log panel and the search over them. No DOM here.
import { yieldToMain } from "../../async-runtime";

const scanCheckStride = 64;

/** A bounded list of log lines. The oldest lines are dropped once `maxLines` is passed. */
export class LogLines {
  private readonly lines: string[] = [];
  private head = 0;
  private partial = "";
  private dropped = 0;

  private readonly maxLines: number;

  constructor(maxLines: number) {
    this.maxLines = maxLines;
  }

  /** Retained lines that have ended with a newline. */
  get complete(): number {
    return this.lines.length - this.head;
  }

  /** Retained lines, counting an unfinished last line. */
  get count(): number {
    return this.complete + Number(this.partial !== "");
  }

  /** Lines dropped so far; a retained line's number in the log is offset by this. */
  get droppedLines(): number {
    return this.dropped;
  }

  get hasPartial(): boolean {
    return this.partial !== "";
  }

  lineAt(index: number): string {
    return this.lines[this.head + index] ?? this.partial;
  }

  /** Add text, which may end in the middle of a line. Returns how many lines were dropped. */
  append(text: string): number {
    const batch = (this.partial + text).split("\n");
    this.partial = batch.pop() ?? "";
    for (const line of batch) this.lines.push(line.replace(/\r$/, ""));
    const overflow = this.complete - this.maxLines;
    if (overflow <= 0) return 0;
    this.head += overflow;
    this.dropped += overflow;
    const compactThreshold = Math.min(100_000, Math.max(16, Math.floor(this.maxLines / 4)));
    if (this.head >= compactThreshold) {
      this.lines.splice(0, this.head);
      this.head = 0;
    }
    return overflow;
  }
}

export interface LogSearchEvents {
  /** The status text or the state of the match buttons may have changed. */
  readonly onStatus: () => void;
  /**
   * A scan finished. `firstLine` is set when the scan found the first match of a new
   * query, which is now selected.
   */
  readonly onSettled: (firstLine: number | undefined) => void;
}

/**
 * Case-insensitive search over `LogLines`. Lines are scanned in time-budgeted slices
 * so a search over a million lines never blocks the page.
 */
export class LogSearch {
  private query = "";
  private scanned = 0;
  private matches: number[] = [];
  private selected = -1;
  private generation = 0;
  private scanning = false;
  private controller: AbortController | null = null;
  private disposed = false;
  private readonly lines: LogLines;
  private readonly scanBudgetMs: number;
  private readonly events: LogSearchEvents;

  constructor(lines: LogLines, scanBudgetMs: number, events: LogSearchEvents) {
    this.lines = lines;
    this.scanBudgetMs = scanBudgetMs;
    this.events = events;
  }

  /** Index of the selected match's line, if a match is selected. */
  get selectedLine(): number | undefined {
    return this.matches[this.selected];
  }

  get navDisabled(): boolean {
    return this.matches.length < 2 || this.scanning;
  }

  get status(): string {
    if (this.query === "") return "";
    if (this.scanning) return "Searching…";
    if (this.selected < 0) return "No matches";
    return `Match ${String(this.selected + 1)} of ${String(this.matches.length)}`;
  }

  setQuery(value: string): void {
    if (this.disposed) return;
    this.cancel();
    this.query = value.toLowerCase();
    this.scanned = 0;
    this.matches = [];
    this.selected = -1;
    this.schedule();
  }

  /** Select the next or previous match, wrapping around. Returns its line. */
  step(delta: 1 | -1): number | undefined {
    const total = this.matches.length;
    if (this.disposed || total === 0) return undefined;
    return this.select((this.selected + delta + total) % total);
  }

  /** Scan lines that arrived since the last scan, if there is a query. */
  schedule(): void {
    if (this.disposed) return;
    if (this.query !== "" && !this.scanning && this.scanned < this.lines.count) {
      this.scanning = true;
      this.generation += 1;
      const controller = new AbortController();
      this.controller = controller;
      this.events.onStatus();
      void this.run(this.generation, controller);
      return;
    }
    this.events.onStatus();
  }

  /** Call before `LogLines.append`: an unfinished last line will change, so scan it again. */
  beforeAppend(): void {
    const complete = this.lines.complete;
    if (!this.lines.hasPartial || this.scanned <= complete) return;
    this.scanned = complete;
    if (this.matches.at(-1) === this.scanned) this.matches.pop();
    if (this.selected >= this.matches.length) this.selected = -1;
  }

  /** Call after `LogLines.append` dropped `overflow` lines: every index moves down. */
  afterDrop(overflow: number): void {
    this.scanned = Math.max(0, this.scanned - overflow);
    if (this.matches.length === 0) return;
    const selectedLine = this.selectedLine;
    const kept = this.matches.filter((line) => line >= overflow);
    this.selected = selectedLine === undefined ? -1 : kept.indexOf(selectedLine);
    this.matches = kept.map((line) => line - overflow);
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }

  private select(index: number): number | undefined {
    const line = this.matches[index];
    if (line !== undefined) this.selected = index;
    return line;
  }

  private cancel(): void {
    this.generation += 1;
    this.controller?.abort();
    this.controller = null;
    this.scanning = false;
  }

  private current(generation: number, controller: AbortController): boolean {
    return !this.disposed && !controller.signal.aborted && generation === this.generation;
  }

  /** Scan until the time budget is spent or every line present at the start is done. */
  private scanSlice(): void {
    const total = this.lines.count;
    const sliceStart = performance.now();
    let sinceCheck = 0;
    while (this.scanned < total) {
      if (this.lines.lineAt(this.scanned).toLowerCase().includes(this.query)) {
        this.matches.push(this.scanned);
      }
      this.scanned += 1;
      sinceCheck += 1;
      if (sinceCheck < scanCheckStride) continue;
      sinceCheck = 0;
      if (performance.now() - sliceStart >= this.scanBudgetMs) break;
    }
  }

  private async run(generation: number, controller: AbortController): Promise<void> {
    try {
      await yieldToMain(controller.signal);
      while (this.current(generation, controller) && this.scanned < this.lines.count) {
        this.scanSlice();
        if (this.scanned < this.lines.count) await yieldToMain(controller.signal);
      }
    } finally {
      if (this.controller === controller) this.controller = null;
      if (generation === this.generation) {
        this.scanning = false;
        if (!this.disposed && !controller.signal.aborted) {
          const first = this.selected < 0 ? this.select(0) : undefined;
          this.events.onSettled(first);
        }
      }
    }
  }
}
