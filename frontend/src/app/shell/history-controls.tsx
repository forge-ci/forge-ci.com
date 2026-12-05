// Back and Forward buttons for the dashboard's own view history.
import type { ReactElement } from "react";

import type { DashboardHistoryController } from "../../dashboard-history";
import { HISTORY_BUTTON, HISTORY_NAV } from "../ui/dashboard";

export interface HistoryControlsProps {
  /** Where each button leads; `null` when there is nowhere to go. */
  readonly back: string | null;
  readonly forward: string | null;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly onBack: () => void;
  readonly onForward: () => void;
}

export function historyControlsProps(controller: DashboardHistoryController): HistoryControlsProps {
  return {
    back: controller.backDestination(),
    forward: controller.forwardDestination(),
    canGoBack: controller.canGoBack(),
    canGoForward: controller.canGoForward(),
    onBack: (): void => {
      controller.goBack();
    },
    onForward: (): void => {
      controller.goForward();
    },
  };
}

export function HistoryControls(props: HistoryControlsProps): ReactElement {
  const backTitle = props.back === null ? "No previous view" : `Back to ${props.back}`;
  const forwardTitle = props.forward === null ? "No next view" : `Forward to ${props.forward}`;
  return (
    <div className={HISTORY_NAV} role="group" aria-label="View history">
      <button
        type="button"
        className={HISTORY_BUTTON}
        data-history-action="back"
        disabled={!props.canGoBack}
        title={backTitle}
        aria-label={backTitle}
        onClick={props.onBack}
      >
        ←
      </button>
      <button
        type="button"
        className={HISTORY_BUTTON}
        data-history-action="forward"
        disabled={!props.canGoForward}
        title={forwardTitle}
        aria-label={forwardTitle}
        onClick={props.onForward}
      >
        →
      </button>
    </div>
  );
}

/** The dashboard nav's leading element: history buttons bound to `controller`. */
export function mainNavLeading(controller: DashboardHistoryController): ReactElement {
  return <HistoryControls {...historyControlsProps(controller)} />;
}
