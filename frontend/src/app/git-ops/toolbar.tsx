import type { ReactElement } from "react";

import type { GroupingMode } from "../../git-ops-view";

import { cn } from "../cn";
import { styles } from "./styles";

const MODES = [
  ["host", "By host"],
  ["org", "By org"],
] as const;

const LEGEND_TITLE =
  "Runtime bars plot elapsed time against each job's recent successful p50 (median) and p95 (95th percentile) durations.";

function RuntimeLegend({ hidden }: { readonly hidden: boolean }): ReactElement {
  return (
    <span
      className={cn(styles.runtimeLegend, hidden ? "hidden" : "inline-flex")}
      title={LEGEND_TITLE}
      hidden={hidden}
      data-ops="runtime-legend"
    >
      <span>Runtime markers:</span>
      <span className={styles.legendItem}>
        <span className={`${styles.legendSwatch} bg-ink`} aria-hidden="true" />
        p50
      </span>
      <span className={styles.legendItem}>
        <span className={`${styles.legendSwatch} bg-series-3`} aria-hidden="true" />
        p95
      </span>
    </span>
  );
}

/** Section title, the By host / By org switch, "Expand all" and the runtime legend. */
export function Toolbar(props: {
  readonly title: string;
  readonly mode: GroupingMode;
  readonly onSetGroupMode: (mode: GroupingMode) => void;
  /** Present when there is more than one group to open or close. */
  readonly bulk: { readonly allOpen: boolean; readonly onSetAll: (open: boolean) => void } | null;
  readonly showLegend: boolean;
}): ReactElement {
  const { bulk } = props;
  return (
    <div className={styles.toolbar}>
      <div className={styles.toolbarLeft}>
        <h3 className={styles.h3Inline}>{props.title}</h3>
        <div className={styles.segmented} role="group" aria-label="Group jobs by">
          {MODES.map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              className={styles.segmentedButton}
              data-ops-action={`group-${mode}`}
              aria-pressed={props.mode === mode}
              onClick={() => {
                props.onSetGroupMode(mode);
              }}
            >
              {label}
            </button>
          ))}
        </div>
        {bulk !== null && (
          <button
            type="button"
            className={styles.bulkToggle}
            data-ops-action="toggle-all"
            onClick={() => {
              bulk.onSetAll(!bulk.allOpen);
            }}
          >
            {bulk.allOpen ? "Collapse all" : "Expand all"}
          </button>
        )}
      </div>
      <RuntimeLegend hidden={!props.showLegend} />
    </div>
  );
}
