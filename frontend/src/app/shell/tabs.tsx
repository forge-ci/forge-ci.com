// A tab strip over panels that their controllers own. Used by the dashboard and by GitOps.
import type { KeyboardEvent, ReactElement, ReactNode } from "react";

import { mountIsland } from "../island";
import { NAV, PANEL_ENTER, TAB, TAB_STRIP } from "../ui/dashboard";

export interface DashboardTab {
  readonly id: string;
  readonly label: string;
  readonly panel: HTMLElement;
  /** Whether the time window control applies to this tab. */
  readonly timeWindow?: boolean;
}

export type TabTransitionDirection = "forward" | "back" | "none";

export interface MountTabsOptions {
  readonly initialId?: string;
  /** Accessible name of the tab list. */
  readonly ariaLabel?: string;
  /** Classes of the `<nav>`, in place of the dashboard's own. */
  readonly className?: string;
  /** Classes of every tab button, in place of the dashboard's own. */
  readonly tabClassName?: string;
  /** Rendered before and after the tab list on every refresh, given the active tab's id. */
  readonly leading?: (activeId: string) => ReactNode;
  readonly trailing?: (activeId: string) => ReactNode;
  readonly onSelect?: (id: string, direction: TabTransitionDirection) => void;
}

export interface TabsController {
  /** The `<nav>` to place in the page. */
  readonly element: HTMLElement;
  readonly activeId: () => string;
  selectById(id: string, options?: { notify?: boolean; direction?: TabTransitionDirection }): void;
  /** Change a tab's label or tooltip. */
  setTab(id: string, patch: { readonly label?: string; readonly title?: string }): void;
  /** Render `leading` and `trailing` again. */
  refresh(): void;
  dispose(): void;
}

interface TabView {
  readonly id: string;
  readonly label: string;
  readonly title: string | undefined;
}

interface NavProps {
  readonly tabs: readonly TabView[];
  readonly activeId: string;
  readonly ariaLabel: string;
  readonly tabClassName: string | undefined;
  readonly leading: ReactNode;
  readonly trailing: ReactNode;
  readonly onSelect: (id: string) => void;
}

/** Index the key moves to, wrapping at both ends. */
function keyTarget(key: string, index: number, last: number): number | undefined {
  switch (key) {
    case "ArrowLeft":
      return index === 0 ? last : index - 1;
    case "ArrowRight":
      return index === last ? 0 : index + 1;
    case "Home":
      return 0;
    case "End":
      return last;
    default:
      return undefined;
  }
}

function Nav(props: NavProps): ReactElement {
  const { tabs, activeId } = props;
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const next = keyTarget(event.key, index, tabs.length - 1);
    const target = next === undefined ? undefined : tabs[next];
    if (next === undefined || target === undefined) return;
    event.preventDefault();
    const sibling = event.currentTarget.parentElement?.children.item(next);
    props.onSelect(target.id);
    if (sibling instanceof HTMLElement) sibling.focus({ preventScroll: true });
  };
  return (
    <>
      {props.leading}
      <div
        className={`${TAB_STRIP} compact:ps-3 compact:pe-5 compact:[mask-image:linear-gradient(to_right,transparent_0%,var(--mask-solid)_7%,var(--mask-solid)_90%,transparent_100%)]`}
        role="tablist"
        aria-label={props.ariaLabel}
      >
        {tabs.map((tab, index) => (
          <button
            key={tab.id}
            type="button"
            id={`tab-${tab.id}`}
            role="tab"
            className={props.tabClassName ?? TAB}
            aria-controls={`panel-${tab.id}`}
            aria-selected={tab.id === activeId}
            tabIndex={tab.id === activeId ? 0 : -1}
            title={tab.title}
            onClick={() => {
              props.onSelect(tab.id);
            }}
            onKeyDown={(event) => {
              onKeyDown(event, index);
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {props.trailing}
    </>
  );
}

function playPanelTransition(panel: HTMLElement, direction: TabTransitionDirection): void {
  panel.classList.remove(...PANEL_ENTER.forward, ...PANEL_ENTER.back);
  if (direction === "none") return;
  const classes = PANEL_ENTER[direction];
  panel.classList.add(...classes);
  panel.addEventListener(
    "animationend",
    () => {
      panel.classList.remove(...classes);
    },
    { once: true },
  );
}

function directionOf(previous: number, index: number): TabTransitionDirection {
  if (previous < 0 || previous === index) return "none";
  return index > previous ? "forward" : "back";
}

/**
 * Build the tab strip and show the initial panel. `controls` is the time window
 * control; it is hidden on tabs it does not apply to.
 */
export function mountTabs(
  tabs: readonly DashboardTab[],
  controls: HTMLElement,
  options: MountTabsOptions = {},
): TabsController {
  const nav = document.createElement("nav");
  nav.className = options.className ?? NAV;
  nav.dataset["ui"] = "nav";
  const island = mountIsland(nav, Nav);
  const views = new Map<string, TabView>(
    tabs.map((tab) => [tab.id, { id: tab.id, label: tab.label, title: undefined }]),
  );
  for (const tab of tabs) {
    tab.panel.id = `panel-${tab.id}`;
    tab.panel.setAttribute("role", "tabpanel");
    tab.panel.setAttribute("aria-labelledby", `tab-${tab.id}`);
    tab.panel.tabIndex = 0;
  }
  let activeIndex = -1;

  const render = (): void => {
    const activeId = tabs[activeIndex]?.id ?? "";
    island.render({
      tabs: [...views.values()],
      activeId,
      ariaLabel: options.ariaLabel ?? "Dashboard views",
      tabClassName: options.tabClassName,
      leading: options.leading?.(activeId),
      trailing: options.trailing?.(activeId),
      onSelect: (id) => {
        const index = tabs.findIndex((tab) => tab.id === id);
        if (index >= 0) select(index, { scroll: true, notify: true });
      },
    });
  };

  function select(
    index: number,
    how: { scroll: boolean; notify: boolean; direction?: TabTransitionDirection | undefined },
  ): void {
    const changed = activeIndex !== index;
    const direction = how.direction ?? directionOf(activeIndex, index);
    const scrollTop = how.scroll && nav.getBoundingClientRect().top <= 0;
    activeIndex = index;
    tabs.forEach((tab, i) => {
      tab.panel.hidden = i !== index;
      if (i === index && changed) playPanelTransition(tab.panel, direction);
    });
    controls.hidden = tabs[index]?.timeWindow !== true;
    render();
    const selected = tabs[index];
    if (how.notify && selected !== undefined) options.onSelect?.(selected.id, direction);
    if (scrollTop) window.scrollTo({ top: 0, behavior: "instant" });
  }

  const initial = tabs.findIndex((tab) => tab.id === options.initialId);
  select(Math.max(0, initial), { scroll: false, notify: false, direction: "none" });

  return {
    element: nav,
    activeId: () => tabs[activeIndex]?.id ?? tabs[0]?.id ?? "",
    selectById: (id, selectOptions): void => {
      const index = tabs.findIndex((tab) => tab.id === id);
      if (index < 0) return;
      select(index, {
        scroll: false,
        notify: selectOptions?.notify ?? false,
        direction: selectOptions?.direction,
      });
    },
    setTab: (id, patch): void => {
      const view = views.get(id);
      if (view === undefined) return;
      const next = { ...view, ...patch };
      if (next.label === view.label && next.title === view.title) return;
      views.set(id, next);
      render();
    },
    refresh: render,
    dispose: (): void => {
      island.unmount();
    },
  };
}
