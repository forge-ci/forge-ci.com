// A log panel that stays small in the DOM however many lines it holds: only the rows in
// view are rendered, and a scaled scrollbar keeps the track below browser height limits.
//
// `logPanel()` owns the lines, the search and the scroll position. It reads layout and
// writes `scrollTop` itself, behind the viewport ref; React renders everything else.
import type { ReactElement } from "react";

import { FrameCoalescer, type DisposableHandle } from "../../async-runtime";
import { type Island, mountIsland } from "../island";
import { LogLines, LogSearch } from "./log-store";
import { cn } from "../cn";
import { Button, H2, Input, Label, P } from "../ui/document";

const rowHeight = 22;
const maxScrollHeight = 8_000_000;

export const MAX_LOG_LINES = 1_200_000;
export const LOG_SCAN_BUDGET_MS = 6;

export interface LogPanelOptions {
  readonly maxLines?: number;
  readonly scanBudgetMs?: number;
  /** Render a paragraph below the panel for `setNote()`. */
  readonly withNote?: boolean;
}

export interface LogPanel extends DisposableHandle {
  readonly append: (text: string) => void;
  /** Show a message below the panel, such as a failed read. Needs `withNote`. */
  readonly setNote: (text: string) => void;
  readonly dispose: () => void;
}

interface LogRow {
  /** Line number in the whole log, counting lines that were dropped. */
  readonly number: number;
  readonly text: string;
  /** The selected search match. */
  readonly match: boolean;
}

/** What the last draw decided; `null` until the first one. */
interface LogFrame {
  readonly trackHeight: number;
  readonly rowsTop: number;
  readonly rows: readonly LogRow[];
}

interface LogPanelViewProps {
  readonly title: string;
  readonly empty: string;
  readonly frame: LogFrame | null;
  readonly status: string;
  readonly navDisabled: boolean;
  readonly note: string | null;
  readonly onSearch: (value: string) => void;
  readonly onPrevious: () => void;
  readonly onNext: () => void;
  readonly onScroll: () => void;
  readonly onViewport: (viewport: HTMLElement | null) => void;
}

/** One line of the log. The virtual list depends on this height. */
const ROW = "h-[22px] px-2";

function LogPanelView(props: LogPanelViewProps): ReactElement {
  const { title, frame, note, onViewport } = props;
  const id = title.toLowerCase().replaceAll(" ", "-");
  const searchLabel = `Search ${title.toLowerCase()}`;
  return (
    <>
      <H2 id={id}>{title}</H2>
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label={searchLabel}>
        <Label htmlFor={`${id}-search`}>{searchLabel}</Label>
        <Input
          type="search"
          className="max-w-full min-w-0"
          id={`${id}-search`}
          onInput={(event) => {
            props.onSearch(event.currentTarget.value);
          }}
        />
        <Button type="button" disabled={props.navDisabled} onClick={props.onPrevious}>
          Previous match
        </Button>
        <Button type="button" disabled={props.navDisabled} onClick={props.onNext}>
          Next match
        </Button>
        <span role="status">{props.status}</span>
      </div>
      <div
        className="h-[calc(22rem+2px)] overflow-auto border border-slate-border bg-slate-surface font-[family-name:monospace] text-[0.875rem]/[22px] [overflow-anchor:none]"
        data-log="viewport"
        // A scrollable region has to be reachable by keyboard.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        role="region"
        aria-labelledby={id}
        onScroll={props.onScroll}
        ref={onViewport}
      >
        <div
          className="relative min-h-[22px] overflow-y-clip"
          data-log="track"
          style={frame === null ? undefined : { height: `${String(frame.trackHeight)}px` }}
        >
          <div
            className="absolute min-w-full whitespace-pre"
            data-log="rows"
            style={frame === null ? undefined : { top: `${String(frame.rowsTop)}px` }}
          >
            {frame?.rows.map((row) => (
              <div key={row.number} className={cn(ROW, row.match && "bg-slate-match")}>
                {`${String(row.number)} ${row.text}`}
              </div>
            ))}
            {frame?.rows.length === 0 && <div className={ROW}>{props.empty}</div>}
          </div>
        </div>
      </div>
      {note !== null && <P>{note}</P>}
    </>
  );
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

interface Layout {
  readonly trackHeight: number;
  /** Where the viewport has to be scrolled to. */
  readonly scrollTop: number;
  /** Whether `scrollTop` differs from where the viewport is now. */
  readonly moved: boolean;
  /** Offset of the viewport's top edge in the unscaled list of rows. */
  readonly top: number;
}

/**
 * Where the viewport and its rows belong once the list holds `total` lines. The viewport
 * was last laid out for `renderedCount` lines and is scrolled to `scrollTop`.
 */
function layoutFor(
  total: number,
  renderedCount: number,
  following: boolean,
  viewport: { readonly height: number; readonly scrollTop: number },
): Layout {
  const prevPhysicalRange = physicalRangeFor(renderedCount, viewport.height);
  const prevLogicalRange = logicalRangeFor(renderedCount, viewport.height);
  const previousTop = (viewport.scrollTop / (prevPhysicalRange || 1)) * prevLogicalRange;

  const resized = renderedCount !== total;
  const trackHeight = trackHeightFor(total);
  const physicalRange = Math.max(0, trackHeight - viewport.height);
  const logicalRange = logicalRangeFor(total, viewport.height);

  let scrollTop = viewport.scrollTop;
  if (following && resized) scrollTop = physicalRange;
  else if (resized) scrollTop = (previousTop * physicalRange) / (logicalRange || 1);
  scrollTop = Math.max(0, Math.min(physicalRange, scrollTop));

  const top = (scrollTop / (physicalRange || 1)) * logicalRange;
  return { trackHeight, scrollTop, moved: resized, top };
}

class LogPanelController implements LogPanel {
  private readonly lines: LogLines;
  private readonly search: LogSearch;
  private readonly island: Island<LogPanelViewProps>;
  private readonly drawCoalescer = new FrameCoalescer();
  private following = true;
  /** Line count the track was last sized for. */
  private renderedCount = 0;
  private viewport: HTMLElement | null = null;
  private frame: LogFrame | null = null;
  private status = "";
  private navDisabled = true;
  private note: string | null;
  private disposed = false;
  private readonly title: string;
  private readonly empty: string;

  constructor(
    host: HTMLElement,
    title: string,
    empty: string,
    options: LogPanelOptions | undefined,
  ) {
    this.title = title;
    this.empty = empty;
    this.lines = new LogLines(Math.max(1, options?.maxLines ?? MAX_LOG_LINES));
    this.search = new LogSearch(
      this.lines,
      Math.max(1, options?.scanBudgetMs ?? LOG_SCAN_BUDGET_MS),
      {
        onStatus: (): void => {
          this.updateStatus();
        },
        onSettled: (firstLine): void => {
          if (firstLine !== undefined) this.jump(firstLine);
          this.updateStatus();
        },
      },
    );
    this.note = options?.withNote === true ? "" : null;
    this.island = mountIsland(host, LogPanelView);
    this.commit();
    this.scheduleDraw();
  }

  readonly append = (text: string): void => {
    if (this.disposed || text === "") return;
    this.search.beforeAppend();
    const overflow = this.lines.append(text);
    if (overflow > 0) this.search.afterDrop(overflow);
    this.scheduleDraw();
    this.search.schedule();
  };

  readonly setNote = (text: string): void => {
    if (this.disposed || this.note === null || this.note === text) return;
    this.note = text;
    this.commit();
  };

  readonly dispose = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    this.drawCoalescer.dispose();
    this.search.dispose();
  };

  private readonly onSearch = (value: string): void => {
    if (this.disposed) return;
    this.search.setQuery(value);
    this.scheduleDraw();
  };

  private readonly onPrevious = (): void => {
    this.step(-1);
  };

  private readonly onNext = (): void => {
    this.step(1);
  };

  private readonly onScroll = (): void => {
    if (this.disposed || this.viewport === null) return;
    // Compare against the track height actually rendered into the DOM (`renderedCount`),
    // not newly appended unrendered lines, so async scroll events fired after a
    // programmatic bottom scroll don't falsely cancel tail-following mid-stream.
    const range = physicalRangeFor(this.renderedCount, this.viewport.clientHeight);
    this.following = range - this.viewport.scrollTop < 2;
    this.scheduleDraw();
  };

  private readonly onViewport = (viewport: HTMLElement | null): void => {
    this.viewport = viewport;
  };

  private readonly draw = (): void => {
    const viewport = this.viewport;
    if (this.disposed || viewport === null) return;

    // Phase 1: READ all layout metrics before any DOM writes.
    const height = viewport.clientHeight;
    const scrollTop = viewport.scrollTop;

    // Phase 2: Pure math (zero layout reads/writes).
    const total = this.lines.count;
    const layout = layoutFor(total, this.renderedCount, this.following, { height, scrollTop });
    this.renderedCount = total;
    const first = Math.floor(layout.top / rowHeight);
    const visible = Math.ceil(height / rowHeight) + 1;
    const selectedLine = this.search.selectedLine;
    const dropped = this.lines.droppedLines;
    const rows: LogRow[] = [];
    for (let i = first; i < Math.min(total, first + visible); i++) {
      rows.push({ number: i + 1 + dropped, text: this.lines.lineAt(i), match: selectedLine === i });
    }

    // Phase 3: WRITE only (zero layout reads after the first write). The track gets its
    // height before the scroll position is set, or the browser would clamp the position.
    this.frame = {
      trackHeight: layout.trackHeight,
      rowsTop: layout.scrollTop - (layout.top % rowHeight),
      rows,
    };
    this.commit();
    if (layout.moved) viewport.scrollTop = layout.scrollTop;
  };

  private commit(): void {
    this.island.render({
      title: this.title,
      empty: this.empty,
      frame: this.frame,
      status: this.status,
      navDisabled: this.navDisabled,
      note: this.note,
      onSearch: this.onSearch,
      onPrevious: this.onPrevious,
      onNext: this.onNext,
      onScroll: this.onScroll,
      onViewport: this.onViewport,
    });
  }

  private scheduleDraw(): void {
    if (!this.disposed) this.drawCoalescer.schedule(this.draw);
  }

  private updateStatus(): void {
    const { status, navDisabled } = this.search;
    if (status === this.status && navDisabled === this.navDisabled) return;
    this.status = status;
    this.navDisabled = navDisabled;
    this.commit();
  }

  private step(delta: 1 | -1): void {
    if (this.disposed) return;
    const line = this.search.step(delta);
    if (line !== undefined) this.jump(line);
  }

  /** Scroll so that `line` is in the middle of the viewport, and stop following the tail. */
  private jump(line: number): void {
    const viewport = this.viewport;
    if (viewport === null) return;
    this.following = false;
    const height = viewport.clientHeight;
    const total = this.lines.count;
    const trackHeight = trackHeightFor(total);
    const physicalRange = Math.max(0, trackHeight - height);
    const logicalRange = logicalRangeFor(total, height);
    const top = Math.max(0, Math.min(logicalRange, (line + 0.5) * rowHeight - height / 2));
    // A scaled scrollbar keeps the track below browser layout height limits.
    if (this.frame?.trackHeight !== trackHeight) {
      this.frame = {
        trackHeight,
        rowsTop: this.frame?.rowsTop ?? 0,
        rows: this.frame?.rows ?? [],
      };
      this.renderedCount = total;
      this.commit();
    }
    viewport.scrollTo({ top: (top * physicalRange) / (logicalRange || 1), behavior: "instant" });
    this.updateStatus();
    this.scheduleDraw();
  }
}

/** Add a log panel at the end of `parent`. */
export function logPanel(
  parent: HTMLElement,
  title: string,
  empty: string,
  options?: LogPanelOptions,
): LogPanel {
  const host = document.createElement("div");
  parent.append(host);
  return new LogPanelController(host, title, empty, options);
}
