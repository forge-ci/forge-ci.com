import { node } from "./git-ops-dom";

const COLLAPSE_MS = 240;
const collapse = { duration: COLLAPSE_MS, easing: "ease-in-out", fill: "forwards" } as const;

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

export async function collapseCompleted(rows: readonly HTMLTableRowElement[]): Promise<void> {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const exiting = new Set(rows);
  const groups = new Set(rows.map((row) => row.closest("details")));
  const animations: Animation[] = [];
  for (const group of groups) {
    if (group === null) continue;
    const groupRows = [...group.querySelectorAll<HTMLTableRowElement>("tbody tr")];
    if (groupRows.every((row) => exiting.has(row))) {
      const height = group.getBoundingClientRect().height;
      group.classList.add("ops-job-collapsing");
      animations.push(
        group.animate(
          [
            { height: `${String(height)}px` },
            { height: "0", marginBottom: "0", borderWidth: "0", opacity: 0 },
          ],
          collapse,
        ),
      );
      continue;
    }
    for (const row of groupRows) {
      if (!exiting.has(row)) continue;
      for (const cell of row.cells) {
        const content = node("div");
        content.className = "ops-job-collapsing";
        content.append(...cell.childNodes);
        cell.append(content);
        const height = content.getBoundingClientRect().height;
        animations.push(
          content.animate(
            [{ height: `${String(height)}px` }, { height: "0", opacity: 0 }],
            collapse,
          ),
          cell.animate([{}, { paddingBlock: "0", borderBlockWidth: "0" }], collapse),
        );
      }
    }
  }
  await Promise.allSettled(animations.map((animation) => animation.finished));
}
