import { node } from "./git-ops-dom";

const SPACE_MS = 240;
const COLOR_MS = 380;

function reducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function markCompleted(row: HTMLTableRowElement, conclusion: string): void {
  const success = conclusion === "success";
  const label = node(
    "span",
    success
      ? "Completed"
      : conclusion.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase()),
  );
  label.className = "ops-job-result";
  label.setAttribute("role", "status");
  row.classList.add(success ? "ops-job-success" : "ops-job-ended");
  row.cells[7]?.replaceChildren(label);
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
    const groupRows = [...group.querySelectorAll<HTMLTableRowElement>("tbody tr")];
    if (groupRows.every((row) => participating.has(row))) {
      const height = group.getBoundingClientRect().height;
      group.classList.add("ops-job-motion-clip");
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
      for (const cell of row.cells) {
        const content = node("div");
        content.className = "ops-job-motion-clip";
        content.append(...cell.childNodes);
        cell.append(content);
        const height = content.getBoundingClientRect().height;
        animations.push(
          content.animate([{ height: `${String(height)}px` }, { height: "0", opacity: 0 }], timing),
          cell.animate([{}, { paddingBlock: "0", borderBlockWidth: "0" }], timing),
        );
      }
    }
  }
  return animations;
}

async function settle(animations: readonly Animation[]): Promise<void> {
  await Promise.allSettled(animations.map((animation) => animation.finished));
}

export async function collapseCompleted(rows: readonly HTMLTableRowElement[]): Promise<void> {
  if (reducedMotion()) return;
  await settle(animateSpace(rows, "normal"));
}

export async function expandArriving(rows: readonly HTMLTableRowElement[]): Promise<void> {
  if (rows.length === 0 || reducedMotion()) return;
  for (const row of rows) row.classList.add("ops-job-entering");
  const expansion = animateSpace(rows, "reverse");
  await settle(expansion);
  for (const animation of expansion) animation.cancel();

  for (const row of rows) {
    const { color, backgroundColor } = getComputedStyle(row);
    row.classList.remove("ops-job-entering");
    if (!row.isConnected) continue;
    row.closest("details")?.classList.remove("ops-job-motion-clip");
    for (const cell of row.cells) {
      const clip = cell.querySelector(":scope > .ops-job-motion-clip");
      if (clip !== null) cell.replaceChildren(...clip.childNodes);
    }
    row.animate([{ color, backgroundColor }, {}], COLOR_MS);
    for (const link of row.querySelectorAll("a")) {
      link.animate([{ color }, {}], COLOR_MS);
    }
  }
}
