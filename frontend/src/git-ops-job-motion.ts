import { node, qs, qsa } from "./git-ops-dom";
import { styles } from "./app/git-ops/styles";

const JOB_MOTION = Object.freeze({
  spaceMs: 240,
  colorMs: 380,
  settleGraceMs: 500,
  maxAnimatedRows: 25,
} as const);
const GROUP_SELECTOR = 'details, [data-ops="host-group"]';
const CLIP_SELECTOR = ":scope > [data-motion-clip]";
const ENTERING = styles.jobEntering.split(" ");

export function unwrapMotionClips(rows: readonly HTMLTableRowElement[]): void {
  for (const row of rows) {
    row.classList.remove(...ENTERING);
    delete row.dataset["entering"];
    row.closest(GROUP_SELECTOR)?.removeAttribute("data-motion-clip");
    for (const cell of row.cells) {
      let clip = qs(cell, CLIP_SELECTOR, HTMLDivElement);
      while (clip !== null) {
        cell.replaceChildren(...clip.childNodes);
        clip = qs(cell, CLIP_SELECTOR, HTMLDivElement);
      }
    }
  }
}

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function reducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function cancelAnimations(animations: readonly Animation[]): void {
  for (const animation of animations) {
    try {
      animation.cancel();
    } catch {
      // Ignore already-disposed or stubbed animations.
    }
  }
}

export function markCompleted(row: HTMLTableRowElement, conclusion: string): void {
  const success = conclusion === "success";
  const label = node(
    "span",
    success
      ? "Completed"
      : conclusion.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase()),
  );
  label.className = styles.jobResult;
  label.setAttribute("role", "status");
  row.classList.add(...(success ? styles.jobSuccess : styles.jobEnded).split(" "));
  row.dataset["jobResult"] = success ? "success" : "ended";
  const stepCell = qs(row, 'td[data-col="step"]', HTMLTableCellElement) ?? row.cells[7];
  stepCell?.replaceChildren(label);
}

/**
 * `mark` lets the owner of a row show it as finished itself (a React-rendered
 * row must not be rewritten from outside). It returns false to fall back to
 * `markCompleted`.
 */
export function collectExitingRows(
  activity: HTMLElement,
  runningKeys: ReadonlySet<string>,
  completions: ReadonlyMap<string, string>,
  mark?: (jobKey: string, conclusion: string) => boolean,
): { readonly previous: Set<string>; readonly exiting: HTMLTableRowElement[] } {
  const exiting: HTMLTableRowElement[] = [];
  const previous = new Set<string>();
  for (const row of qsa(activity, "tr[data-running-job]", HTMLTableRowElement)) {
    const key = row.dataset["runningJob"] ?? "";
    previous.add(key);
    if (row.dataset["jobResult"] !== undefined) continue;
    const conclusion = completions.get(key);
    if (conclusion === undefined || runningKeys.has(key)) continue;
    if (mark?.(key, conclusion) !== true) markCompleted(row, conclusion);
    exiting.push(row);
  }
  return { previous, exiting };
}

interface CellSpacePlan {
  readonly cell: HTMLTableCellElement;
  clip: HTMLDivElement | null;
  readonly height: number;
}

interface RowSpacePlan {
  readonly row: HTMLTableRowElement;
  readonly isGrid: boolean;
  readonly cells: readonly CellSpacePlan[];
}

interface GroupSpacePlan {
  readonly group: Element;
  readonly height: number;
}

interface SpacePlan {
  readonly fullGroups: readonly GroupSpacePlan[];
  readonly rows: readonly RowSpacePlan[];
}

interface RowColorPlan {
  readonly row: HTMLTableRowElement;
  readonly color: string;
  readonly backgroundColor: string;
}

function parsePx(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function measureCellHeight(
  cell: HTMLTableCellElement,
  existingClip: HTMLDivElement | null,
): number {
  if (existingClip !== null) return existingClip.getBoundingClientRect().height;
  const rectHeight = cell.getBoundingClientRect().height;
  const cs = getComputedStyle(cell);
  const chrome =
    parsePx(cs.paddingTop) +
    parsePx(cs.paddingBottom) +
    parsePx(cs.borderTopWidth) +
    parsePx(cs.borderBottomWidth);
  return Math.max(0, rectHeight - chrome);
}

function measureRowPlan(row: HTMLTableRowElement): RowSpacePlan {
  const isGrid = getComputedStyle(row).display === "grid";
  const cells: CellSpacePlan[] = [];
  for (const cell of row.cells) {
    const clip = qs(cell, CLIP_SELECTOR, HTMLDivElement);
    cells.push({ cell, clip, height: measureCellHeight(cell, clip) });
  }
  return { row, isGrid, cells };
}

// Phase 1 (Reads only): collect all geometry and computed styles before any DOM write.
function measureSpacePlan(rows: readonly HTMLTableRowElement[]): SpacePlan {
  const participating = new Set(rows);
  const groups = new Set(rows.map((row) => row.closest(GROUP_SELECTOR)));
  const fullGroups: GroupSpacePlan[] = [];
  const rowPlans: RowSpacePlan[] = [];
  for (const group of groups) {
    if (group === null) continue;
    const groupRows = qsa(group, "tbody tr:not([data-host-org])", HTMLTableRowElement);
    if (groupRows.length > 0 && groupRows.every((row) => participating.has(row))) {
      fullGroups.push({ group, height: group.getBoundingClientRect().height });
      continue;
    }
    for (const row of groupRows) {
      if (participating.has(row)) rowPlans.push(measureRowPlan(row));
    }
  }
  return { fullGroups, rows: rowPlans };
}

// Phase 2 (DOM writes only): apply motion classes and wrap cells without reading layout.
function applySpaceWrappers(plan: SpacePlan, enteringRows?: readonly HTMLTableRowElement[]): void {
  if (enteringRows !== undefined) {
    for (const row of enteringRows) {
      row.classList.add(...ENTERING);
      row.dataset["entering"] = "";
    }
  }
  for (const { group } of plan.fullGroups) {
    group.setAttribute("data-motion-clip", "");
  }
  for (const rowPlan of plan.rows) {
    for (const cellPlan of rowPlan.cells) {
      if (cellPlan.clip !== null) continue;
      const content = node("div");
      content.className = styles.motionClip;
      content.dataset["motionClip"] = "";
      content.append(...cellPlan.cell.childNodes);
      cellPlan.cell.append(content);
      cellPlan.clip = content;
    }
  }
}

function startRowAnimations(rowPlan: RowSpacePlan, timing: KeyframeAnimationOptions): Animation[] {
  const animations: Animation[] = [];
  if (rowPlan.isGrid) {
    animations.push(
      rowPlan.row.animate([{}, { paddingBlock: "0", rowGap: "0", borderBlockWidth: "0" }], timing),
    );
  }
  for (const cellPlan of rowPlan.cells) {
    if (cellPlan.clip === null) continue;
    animations.push(
      cellPlan.clip.animate(
        [{ height: `${String(cellPlan.height)}px` }, { height: "0", opacity: 0 }],
        timing,
      ),
      cellPlan.cell.animate([{}, { paddingBlock: "0", borderBlockWidth: "0" }], timing),
    );
  }
  return animations;
}

// Phase 3 (WAAPI animations only): start animations using pre-measured heights.
function startSpaceAnimations(plan: SpacePlan, direction: PlaybackDirection): Animation[] {
  const timing = {
    direction,
    duration: JOB_MOTION.spaceMs,
    easing: "ease-in-out",
    fill: "both",
  } as const;
  const animations: Animation[] = [];
  for (const { group, height } of plan.fullGroups) {
    animations.push(
      group.animate(
        [
          { height: `${String(height)}px` },
          { height: "0", marginBottom: "0", borderWidth: "0", opacity: 0 },
        ],
        timing,
      ),
    );
  }
  for (const rowPlan of plan.rows) {
    animations.push(...startRowAnimations(rowPlan, timing));
  }
  return animations;
}

function animateSpace(
  rows: readonly HTMLTableRowElement[],
  direction: PlaybackDirection,
  enteringRows?: readonly HTMLTableRowElement[],
): Animation[] {
  const plan = measureSpacePlan(rows);
  applySpaceWrappers(plan, enteringRows);
  return startSpaceAnimations(plan, direction);
}

function measureRowColors(rows: readonly HTMLTableRowElement[]): RowColorPlan[] {
  const plans: RowColorPlan[] = [];
  for (const row of rows) {
    if (!row.isConnected) continue;
    const { color, backgroundColor } = getComputedStyle(row);
    plans.push({ row, color, backgroundColor });
  }
  return plans;
}

function startColorAnimations(plans: readonly RowColorPlan[]): Animation[] {
  const animations: Animation[] = [];
  for (const { row, color, backgroundColor } of plans) {
    if (!row.isConnected) continue;
    animations.push(row.animate([{ color, backgroundColor }, {}], JOB_MOTION.colorMs));
    for (const link of row.querySelectorAll("a")) {
      animations.push(link.animate([{ color }, {}], JOB_MOTION.colorMs));
    }
  }
  return animations;
}

async function settle(
  animations: readonly Animation[],
  signal?: AbortSignal,
  timeoutMs: number = JOB_MOTION.spaceMs + JOB_MOTION.settleGraceMs,
): Promise<void> {
  if (animations.length === 0 || signal?.aborted === true) return;
  let timer: number | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      timer = window.setTimeout(done, timeoutMs);
      if (signal !== undefined) {
        onAbort = done;
        signal.addEventListener("abort", done, { once: true });
      }
      void Promise.allSettled(animations.map((animation) => animation.finished)).then(done);
    });
  } finally {
    window.clearTimeout(timer);
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export async function collapseCompleted(
  rows: readonly HTMLTableRowElement[],
  signal?: AbortSignal,
): Promise<void> {
  if (
    rows.length === 0 ||
    rows.length > JOB_MOTION.maxAnimatedRows ||
    isAborted(signal) ||
    reducedMotion()
  ) {
    return;
  }
  const animations = animateSpace(rows, "normal");
  try {
    await settle(animations, signal, JOB_MOTION.spaceMs + JOB_MOTION.settleGraceMs);
  } finally {
    cancelAnimations(animations);
    unwrapMotionClips(rows);
  }
}

export async function expandArriving(
  rows: readonly HTMLTableRowElement[],
  signal?: AbortSignal,
): Promise<void> {
  if (
    rows.length === 0 ||
    rows.length > JOB_MOTION.maxAnimatedRows ||
    isAborted(signal) ||
    reducedMotion()
  ) {
    return;
  }
  const expansion = animateSpace(rows, "reverse", rows);
  try {
    await settle(expansion, signal, JOB_MOTION.spaceMs + JOB_MOTION.settleGraceMs);
  } finally {
    cancelAnimations(expansion);
  }

  if (isAborted(signal)) {
    unwrapMotionClips(rows);
    return;
  }

  // Phase 1 (Reads only): sample entering colors for all rows before unwrapping.
  const colorPlans = measureRowColors(rows);
  // Phase 2 (DOM writes only): remove entering class and unwrap motion clips.
  unwrapMotionClips(rows);
  if (isAborted(signal)) return;
  // Phase 3 (WAAPI animations only): animate colors from pre-measured values.
  const colorAnimations = startColorAnimations(colorPlans);
  if (colorAnimations.length === 0) return;
  try {
    await settle(colorAnimations, signal, JOB_MOTION.colorMs + JOB_MOTION.settleGraceMs);
  } finally {
    cancelAnimations(colorAnimations);
  }
}
