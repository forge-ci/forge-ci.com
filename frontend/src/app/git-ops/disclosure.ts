// Open/closed state of the activity view's groups.
//
// The state object belongs to the Git Ops controller, which also prunes it and
// reads it for the URL. Components go through this small API and never touch
// the sets themselves.
import type { GroupingMode } from "../../git-ops-view";
import type { GroupDisclosureState } from "../../git-ops/state";

export interface ActivityDisclosure {
  readonly groupMode: () => GroupingMode;
  /** The user opened this group. */
  readonly opened: (key: string) => boolean;
  /** The user closed this group. */
  readonly collapsed: (key: string) => boolean;
  readonly setOpen: (key: string, open: boolean) => void;
  readonly showQueue: () => boolean;
  readonly toggleQueue: () => void;
}

export function createDisclosure(state: GroupDisclosureState): ActivityDisclosure {
  return {
    groupMode: () => state.groupMode,
    opened: (key) => state.opened.has(key),
    collapsed: (key) => state.collapsed.has(key),
    setOpen: (key, open): void => {
      if (open) {
        state.collapsed.delete(key);
        state.opened.add(key);
      } else {
        state.opened.delete(key);
        state.collapsed.add(key);
      }
    },
    showQueue: () => state.showQueue,
    toggleQueue: (): void => {
      state.showQueue = !state.showQueue;
    },
  };
}
