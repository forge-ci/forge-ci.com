// The job table shell and its job row, shared by every Git Ops job list.
import type { ReactElement, ReactNode } from "react";

import type { EnhancedJobRowView } from "../../git-ops-view";
import { cn } from "../cn";
import { SCROLL, SCROLL_BASE } from "../ui/dashboard";
import { JOB_COLUMNS, ROW_TONE_CLASS } from "./columns";
import { ActionsCell, JobCell, RunnerCell, RuntimeCell, StepCell } from "./job-cells";
import { styles } from "./styles";

/** Classes of a job cell. A tree row indents its first cell, or itself once it is a card. */
function cellClass(index: number, tree: boolean): string {
  const column = JOB_COLUMNS[index];
  if (index === 0) {
    return tree
      ? cn(styles.jobTdFirstTree, column?.card)
      : cn(styles.jobTd, styles.jobTdFirst, column?.width, column?.card);
  }
  return cn(styles.jobTd, tree ? undefined : column?.width, column?.card);
}

/** Scroll container, column widths and header. The explicit roles survive the card layout. */
export function JobsTable(props: {
  readonly id?: string;
  readonly hidden?: boolean;
  /** Inside a host or organization group, which draws the frame. */
  readonly grouped?: boolean;
  readonly children: ReactNode;
}): ReactElement {
  return (
    <div
      className={props.grouped === true ? `${SCROLL_BASE} ${styles.groupScroll}` : SCROLL}
      data-ui="scroll"
      id={props.id}
      hidden={props.hidden}
    >
      <table className={styles.jobsTable} role="table" data-ops="jobs-table">
        <colgroup>
          {JOB_COLUMNS.map((column) => (
            <col key={column.key} className={column.width} />
          ))}
        </colgroup>
        <thead role="rowgroup" className={styles.jobsHead}>
          <tr role="row">
            {JOB_COLUMNS.map((column) => (
              <th
                key={column.key}
                scope="col"
                role="columnheader"
                className={`${styles.jobsTh} ${column.width}`}
                data-col={column.key}
              >
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup" className={styles.jobsBody}>
          {props.children}
        </tbody>
      </table>
    </div>
  );
}

function completionLabel(conclusion: string): string {
  if (conclusion === "success") return "Completed";
  return conclusion.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());
}

function jobCells(row: EnhancedJobRowView, conclusion: string | undefined): ReactElement[] {
  return [
    <JobCell key="job" row={row} />,
    <RunnerCell key="runner" row={row} />,
    conclusion === undefined ? (
      <StepCell key="step" view={row.stepProgress} />
    ) : (
      // A finished job keeps its row for a moment and says how it ended.
      <span key="result" className={styles.jobResult} role="status">
        {completionLabel(conclusion)}
      </span>
    ),
    <RuntimeCell key="runtime" view={row.runtime} queued={row.state === "queued"} />,
    <ActionsCell key="links" row={row} />,
  ];
}

export interface TreePlacement {
  readonly id: string;
  readonly org: string;
  readonly repo: string;
  readonly hidden: boolean;
}

export function JobRow(props: {
  readonly row: EnhancedJobRowView;
  /** Set once the job has finished and the row is about to leave. */
  readonly conclusion: string | undefined;
  /** Where the row sits in the By-host tree; absent in flat tables. */
  readonly tree?: TreePlacement;
}): ReactElement {
  const { row, conclusion, tree } = props;
  const ended = conclusion === undefined ? null : conclusion === "success";
  return (
    <tr
      id={tree?.id}
      role="row"
      hidden={tree?.hidden}
      className={cn(
        tree?.hidden === true ? "hidden" : styles.jobRow,
        tree === undefined ? styles.jobRowFlat : styles.jobRowTree,
        ROW_TONE_CLASS[row.tone],
        ended === true && styles.jobSuccess,
        ended === false && styles.jobEnded,
      )}
      data-job-result={ended === null ? undefined : ended ? "success" : "ended"}
      data-parent-org={tree?.org}
      data-parent-repo={tree?.repo}
      data-running-job={row.state === "running" ? row.key : undefined}
    >
      {jobCells(row, conclusion).map((cell, index) => {
        const column = JOB_COLUMNS[index];
        return (
          <td
            key={column?.key ?? index}
            role="cell"
            data-col={column?.key}
            className={cellClass(index, tree !== undefined)}
          >
            {cell}
          </td>
        );
      })}
    </tr>
  );
}

/** A flat list of jobs: the queue, an org group, or the finished list. */
export function FlatJobsTable(props: {
  readonly rows: readonly EnhancedJobRowView[];
  readonly completed: ReadonlyMap<string, string>;
  readonly grouped?: boolean;
}): ReactElement {
  return (
    <JobsTable grouped={props.grouped === true}>
      {props.rows.map((row) => (
        <JobRow key={row.key} row={row} conclusion={props.completed.get(row.key)} />
      ))}
    </JobsTable>
  );
}
