// The By-host tree as an island inside the legacy Git Ops activity view.
//
// The legacy view still owns the toolbar, the feed, the update gate and the
// row animations. It keeps `section` in the page across refreshes and calls
// `render()` with fresh data; React then updates rows in place.
import { mountIsland } from "../island";
import { ByHostTree } from "./by-host-tree";
import { jobKeys, type ByHostTreeProps, type HostGroupModel, type TreeDisclosure } from "./model";

export interface ByHostIsland {
  /** The "Running" section. Stays in the document between refreshes. */
  readonly section: HTMLElement;
  /** Where the tree renders, inside `section` after the toolbar. */
  readonly element: HTMLElement;
  /**
   * Render the tree. `feed` identifies the data: completion marks are kept
   * while the same feed is re-rendered and dropped when a new one arrives.
   */
  readonly render: (
    hosts: readonly HostGroupModel[],
    disclosure: TreeDisclosure,
    feed: object,
  ) => void;
  /**
   * Show a running row as finished before it leaves. Returns false when the
   * tree does not show that job, so the caller can handle the row itself.
   */
  readonly markCompleted: (jobKey: string, conclusion: string) => boolean;
  readonly dispose: () => void;
}

const CLOSED: TreeDisclosure = {
  isHostOpen: () => false,
  setHostOpen: () => undefined,
  isScopeOpen: () => false,
  setScopeOpen: () => undefined,
};

export function createByHostIsland(): ByHostIsland {
  const section = document.createElement("section");
  const element = document.createElement("div");
  const island = mountIsland(element, (props: ByHostTreeProps) => <ByHostTree {...props} />);
  const completed = new Map<string, string>();
  let hosts: readonly HostGroupModel[] = [];
  let disclosure = CLOSED;
  let lastFeed: object | null = null;
  let shown = new Set<string>();

  const draw = (): void => {
    island.render({ hosts, disclosure, completed: new Map(completed) });
  };

  return {
    section,
    element,
    render(nextHosts, nextDisclosure, feed): void {
      if (feed !== lastFeed) completed.clear();
      lastFeed = feed;
      hosts = nextHosts;
      disclosure = nextDisclosure;
      shown = jobKeys(hosts);
      draw();
    },
    markCompleted(jobKey, conclusion): boolean {
      if (!element.isConnected || !shown.has(jobKey)) return false;
      completed.set(jobKey, conclusion);
      draw();
      return true;
    },
    dispose(): void {
      island.unmount();
    },
  };
}
