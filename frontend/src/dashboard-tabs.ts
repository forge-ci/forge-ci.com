export interface DashboardTab {
  readonly id: string;
  readonly label: string;
  readonly panel: HTMLElement;
  readonly timeWindow?: boolean;
}

export type TabTransitionDirection = "forward" | "back" | "none";

export interface MountTabsOptions {
  readonly initialId?: string;
  readonly leading?: HTMLElement;
  readonly onSelect?: (id: string, direction: TabTransitionDirection) => void;
  readonly onReady?: (controller: TabsController) => void;
}

export interface TabsController {
  readonly activeId: () => string;
  selectById(id: string, options?: { notify?: boolean; direction?: TabTransitionDirection }): void;
}

function triggerPanelTransition(panel: HTMLElement, direction: TabTransitionDirection): void {
  panel.classList.remove("panel-enter-forward", "panel-enter-back");
  if (direction === "none") return;
  const cls = direction === "back" ? "panel-enter-back" : "panel-enter-forward";
  panel.classList.add(cls);
  const cleanup = (): void => {
    panel.classList.remove(cls);
  };
  panel.addEventListener("animationend", cleanup, { once: true });
}

function createTabButton(tab: DashboardTab): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = tab.label;
  button.id = `tab-${tab.id}`;
  button.setAttribute("role", "tab");
  button.setAttribute("aria-controls", `panel-${tab.id}`);
  tab.panel.id = `panel-${tab.id}`;
  tab.panel.setAttribute("role", "tabpanel");
  tab.panel.setAttribute("aria-labelledby", button.id);
  tab.panel.tabIndex = 0;
  return button;
}

function bindTabEvents(
  buttons: readonly HTMLButtonElement[],
  onSelectIndex: (index: number) => void,
): void {
  buttons.forEach((button, index) => {
    button.addEventListener("click", () => {
      onSelectIndex(index);
    });
    button.addEventListener("keydown", (event) => {
      const last = buttons.length - 1;
      const next = (
        {
          ArrowLeft: index === 0 ? last : index - 1,
          ArrowRight: index === last ? 0 : index + 1,
          Home: 0,
          End: last,
        } as Record<string, number | undefined>
      )[event.key];
      if (next === undefined) return;
      event.preventDefault();
      onSelectIndex(next);
      buttons[next]?.focus({ preventScroll: true });
    });
  });
}

export function mountTabs(
  tabs: readonly DashboardTab[],
  controls: HTMLElement,
  options?: MountTabsOptions,
): HTMLElement {
  const nav = document.createElement("nav");
  nav.className = "dashboard-nav";
  if (options?.leading !== undefined) nav.append(options.leading);

  const list = document.createElement("div");
  list.className = "dashboard-tabs";
  list.setAttribute("role", "tablist");
  list.setAttribute("aria-label", "Dashboard views");
  nav.append(list);

  const buttons = tabs.map((tab) => {
    const button = createTabButton(tab);
    list.append(button);
    return button;
  });

  let activeIndex = -1;

  function select(
    index: number,
    scroll: boolean,
    notify = true,
    directionOverride?: TabTransitionDirection,
  ): void {
    const previousIndex = activeIndex;
    const changed = previousIndex !== index;
    const direction: TabTransitionDirection =
      directionOverride ??
      (previousIndex < 0 || !changed ? "none" : index > previousIndex ? "forward" : "back");
    const shouldScrollTop = scroll && nav.getBoundingClientRect().top <= 0;
    activeIndex = index;
    tabs.forEach((tab, i) => {
      const active = index === i;
      tab.panel.hidden = !active;
      if (active && changed) triggerPanelTransition(tab.panel, direction);
      const button = buttons[i];
      if (button !== undefined) {
        button.tabIndex = active ? 0 : -1;
        button.setAttribute("aria-selected", String(active));
      }
    });
    controls.hidden = tabs[index]?.timeWindow !== true;
    const selectedTab = tabs[index];
    if (notify && selectedTab !== undefined) options?.onSelect?.(selectedTab.id, direction);
    if (shouldScrollTop) window.scrollTo({ top: 0, behavior: "instant" });
  }

  bindTabEvents(buttons, (index) => {
    select(index, true);
  });

  const controller: TabsController = {
    activeId: () => tabs[activeIndex]?.id ?? tabs[0]?.id ?? "",
    selectById: (id, selectOptions) => {
      const targetIndex = tabs.findIndex((tab) => tab.id === id);
      if (targetIndex < 0) return;
      select(
        targetIndex,
        false,
        selectOptions?.notify ?? false,
        selectOptions?.direction ?? undefined,
      );
    },
  };

  const initialIndex =
    options?.initialId === undefined
      ? 0
      : Math.max(
          0,
          tabs.findIndex((tab) => tab.id === options.initialId),
        );
  select(initialIndex, false, false, "none");
  options?.onReady?.(controller);
  return nav;
}
