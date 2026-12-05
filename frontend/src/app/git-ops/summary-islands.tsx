// The KPI cards and the status area as islands inside the legacy Git Ops controller.
import { mountIsland } from "../island";
import { KpiCards, type KpiCardsProps } from "./kpi-cards";
import { isStatusAreaEmpty, StatusArea, type StatusAreaProps } from "./status-area";

export type { KpiCardsProps } from "./kpi-cards";
export type { KpiCardAction } from "./kpi-specs";

export interface KpiIsland {
  readonly render: (props: KpiCardsProps) => void;
  /** Show the pressed card for a new Status filter before the next feed arrives. */
  readonly setActiveStatus: (status: string) => void;
  readonly dispose: () => void;
}

function createKpiIsland(container: HTMLElement): KpiIsland {
  const island = mountIsland(container, (props: KpiCardsProps) => <KpiCards {...props} />);
  let last: KpiCardsProps | null = null;
  return {
    render(props): void {
      last = props;
      island.render(props);
    },
    setActiveStatus(status): void {
      if (last === null || last.activeStatus === status) return;
      last = { ...last, activeStatus: status };
      island.render(last);
    },
    dispose(): void {
      island.unmount();
    },
  };
}

export interface StatusIsland {
  /** Render the area and hide its container when there is nothing to say. */
  readonly render: (props: StatusAreaProps) => void;
  readonly dispose: () => void;
}

function createStatusIsland(container: HTMLElement): StatusIsland {
  const island = mountIsland(container, (props: StatusAreaProps) => <StatusArea {...props} />);
  return {
    render(props): void {
      container.hidden = isStatusAreaEmpty(props);
      island.render(props);
    },
    dispose(): void {
      island.unmount();
    },
  };
}

export interface SummaryIslands {
  readonly kpi: KpiIsland;
  readonly status: StatusIsland;
  readonly dispose: () => void;
}

/** Mount the KPI cards and the status area in the two containers the controller owns. */
export function createSummaryIslands(cards: HTMLElement, status: HTMLElement): SummaryIslands {
  const islands = { kpi: createKpiIsland(cards), status: createStatusIsland(status) };
  return {
    ...islands,
    dispose(): void {
      islands.kpi.dispose();
      islands.status.dispose();
    },
  };
}
