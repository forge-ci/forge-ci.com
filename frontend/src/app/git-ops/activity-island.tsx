// The Jobs activity view as an island inside the legacy Git Ops controller.
//
// The controller still owns the feed, the filters, the update gate and the row
// animations. It calls `render()` with fresh data; React updates rows in place.
import styles from "../../git-ops.module.css";
import type { GroupDisclosureState } from "../../git-ops/state";
import { mountIsland } from "../island";
import { ActivityView, type ActivityViewProps } from "./activity-view";
import { createDisclosure } from "./disclosure";

export type ActivityInput = Pick<
  ActivityViewProps,
  "feed" | "statusFilter" | "hasActiveQuery" | "onSetGroupMode"
>;

export interface ActivityIsland {
  /**
   * Render the view. Completion marks are kept while the same feed object is
   * re-rendered and dropped when a new one arrives. `animateSwap` fades the
   * view in after a filter or grouping change.
   */
  readonly render: (input: ActivityInput, animateSwap?: boolean) => void;
  /**
   * Show a running row as finished before it leaves. Returns false when the
   * view does not show that job.
   */
  readonly markCompleted: (jobKey: string, conclusion: string) => boolean;
  readonly dispose: () => void;
}

interface FocusMark {
  readonly groupKey: string | undefined;
  readonly action: string | undefined;
}

function focusMark(container: HTMLElement): FocusMark | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !container.contains(active)) return null;
  return { groupKey: active.dataset["groupKey"], action: active.dataset["opsAction"] };
}

/** Switching sections replaces the toolbar; put focus back on the matching control. */
function restoreFocus(container: HTMLElement, mark: FocusMark | null): void {
  if (mark === null || container.contains(document.activeElement)) return;
  let selector: string | null = null;
  if (mark.groupKey !== undefined) {
    selector = `:is(summary, button)[data-group-key="${CSS.escape(mark.groupKey)}"]`;
  } else if (mark.action !== undefined) {
    selector = `button[data-ops-action="${CSS.escape(mark.action)}"]`;
  }
  const target = selector === null ? null : container.querySelector(selector);
  if (target instanceof HTMLElement) target.focus({ preventScroll: true });
}

/** Fade the activity view in after a filter or grouping change. */
function playSwapAnimation(activity: HTMLElement): void {
  activity.classList.remove(styles.opsActivityEnter);
  requestAnimationFrame(() => {
    activity.classList.add(styles.opsActivityEnter);
  });
  activity.addEventListener(
    "animationend",
    () => {
      activity.classList.remove(styles.opsActivityEnter);
    },
    { once: true },
  );
}

export function createActivityIsland(
  container: HTMLElement,
  state: GroupDisclosureState,
): ActivityIsland {
  const island = mountIsland(container, (props: ActivityViewProps) => <ActivityView {...props} />);
  const disclosure = createDisclosure(state);
  const completed = new Map<string, string>();
  let input: ActivityInput | null = null;

  const draw = (): void => {
    if (input === null) return;
    const mark = focusMark(container);
    island.render({ ...input, disclosure, completed: new Map(completed) });
    restoreFocus(container, mark);
  };

  return {
    render(next, animateSwap = false): void {
      if (next.feed !== input?.feed) completed.clear();
      input = next;
      draw();
      if (animateSwap) playSwapAnimation(container);
    },
    markCompleted(jobKey, conclusion): boolean {
      const row = container.querySelector(`tr[data-running-job="${CSS.escape(jobKey)}"]`);
      if (row === null) return false;
      completed.set(jobKey, conclusion);
      draw();
      return true;
    },
    dispose(): void {
      island.unmount();
    },
  };
}
