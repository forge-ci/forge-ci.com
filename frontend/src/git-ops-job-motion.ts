import { node, qs, qsa } from "./git-ops-dom";
import styles from "./git-ops.module.css";

const SPACE_MS = 240;
const COLOR_MS = 380;
const SETTLE_GRACE_MS = 500;
const MAX_ANIMATED_ROWS = 25;
const CLIP_SELECTOR = `:scope > .${styles.opsJobMotionClip}`;

function unwrapMotionClips(rows: readonly HTMLTableRowElement[]): void {
  for (const row of rows) {
    row.classList.remove(styles.opsJobEntering);
    row.closest("details")?.classList.remove(styles.opsJobMotionClip);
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
  label.className = styles.opsJobResult;
  label.setAttribute("role", "status");
  row.classList.add(success ? styles.opsJobSuccess : styles.opsJobEnded);
  const stepCell = qs(row, 'td[data-col="step"]', HTMLTableCellElement) ?? row.cells[7];
  stepCell?.replaceChildren(label);
}

function animateCellSpace(
  cell: HTMLTableCellElement,
  timing: KeyframeAnimationOptions,
): Animation[] {
  let content = qs(cell, CLIP_SELECTOR, HTMLDivElement);
  if (content === null) {
    content = node("div");
    content.className = styles.opsJobMotionClip;
    content.append(...cell.childNodes);
    cell.append(content);
  }
  const height = content.getBoundingClientRect().height;
  return [
    content.animate([{ height: `${String(height)}px` }, { height: "0", opacity: 0 }], timing),
    cell.animate([{}, { paddingBlock: "0", borderBlockWidth: "0" }], timing),
  ];
}

function animateRowSpace(row: HTMLTableRowElement, timing: KeyframeAnimationOptions): Animation[] {
  const animations: Animation[] = [];
  if (getComputedStyle(row).display === "grid") {
    animations.push(
      row.animate([{}, { paddingBlock: "0", rowGap: "0", borderBlockWidth: "0" }], timing),
    );
  }
  for (const cell of row.cells) {
    animations.push(...animateCellSpace(cell, timing));
  }
  return animations;
}

function animateSpace(
  rows: readonly HTMLTableRowElement[],
  direction: PlaybackDirection,
): Animation[] {
  const participating = new Set(rows);
  const timing = { direction, duration: SPACE_MS, easing: "ease-in-out", fill: "both" } as const;
  const groups = new Set(rows.map((row) => row.closest("details")));
  const animations: Animation[] = [];
  for (const group of groups) {
    if (group === null) continue;
    const groupRows = qsa(group, "tbody tr", HTMLTableRowElement);
    if (groupRows.every((row) => participating.has(row))) {
      const height = group.getBoundingClientRect().height;
      group.classList.add(styles.opsJobMotionClip);
      animations.push(
        group.animate(
          [
            { height: `${String(height)}px` },
            { height: "0", marginBottom: "0", borderWidth: "0", opacity: 0 },
          ],
          timing,
        ),
      );
      continue;
    }
    for (const row of groupRows) {
      if (!participating.has(row)) continue;
      animations.push(...animateRowSpace(row, timing));
    }
  }
  return animations;
}

async function settle(
  animations: readonly Animation[],
  signal?: AbortSignal,
  timeoutMs: number = SPACE_MS + SETTLE_GRACE_MS,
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
    rows.length > MAX_ANIMATED_ROWS ||
    isAborted(signal) ||
    reducedMotion()
  ) {
    return;
  }
  const animations = animateSpace(rows, "normal");
  try {
    await settle(animations, signal, SPACE_MS + SETTLE_GRACE_MS);
  } finally {
    cancelAnimations(animations);
    if (isAborted(signal)) unwrapMotionClips(rows);
  }
}

export async function expandArriving(
  rows: readonly HTMLTableRowElement[],
  signal?: AbortSignal,
): Promise<void> {
  if (
    rows.length === 0 ||
    rows.length > MAX_ANIMATED_ROWS ||
    isAborted(signal) ||
    reducedMotion()
  ) {
    return;
  }
  for (const row of rows) row.classList.add(styles.opsJobEntering);
  const expansion = animateSpace(rows, "reverse");
  try {
    await settle(expansion, signal, SPACE_MS + SETTLE_GRACE_MS);
  } finally {
    cancelAnimations(expansion);
  }

  if (isAborted(signal)) {
    unwrapMotionClips(rows);
    return;
  }

  const colorAnimations: Animation[] = [];
  for (const row of rows) {
    const { color, backgroundColor } = getComputedStyle(row);
    row.classList.remove(styles.opsJobEntering);
    if (!row.isConnected) continue;
    row.closest("details")?.classList.remove(styles.opsJobMotionClip);
    for (const cell of row.cells) {
      let clip = qs(cell, CLIP_SELECTOR, HTMLDivElement);
      while (clip !== null) {
        cell.replaceChildren(...clip.childNodes);
        clip = qs(cell, CLIP_SELECTOR, HTMLDivElement);
      }
    }
    if (isAborted(signal)) continue;
    colorAnimations.push(row.animate([{ color, backgroundColor }, {}], COLOR_MS));
    for (const link of row.querySelectorAll("a")) {
      colorAnimations.push(link.animate([{ color }, {}], COLOR_MS));
    }
  }
  if (colorAnimations.length === 0) return;
  try {
    await settle(colorAnimations, signal, COLOR_MS + SETTLE_GRACE_MS);
  } finally {
    cancelAnimations(colorAnimations);
  }
}
