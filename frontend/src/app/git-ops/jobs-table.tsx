// The job table shell and its job row, shared by every Git Ops job list.
import type { ReactElement, ReactNode } from "react";

import type { EnhancedJobRowView } from "../../git-ops-view";
import styles from "../../git-ops.module.css";
import { cn } from "../cn";
import { JOB_COLUMNS, ROW_TONE_CLASS } from "./columns";
import { ActionsCell, JobCell, RunnerCell, RuntimeCell, StepCell } from "./job-cells";

// Tree rows: `tree-inset-3` on the first cell, or on the row once it is a card.
const TREE_ROW = "cards:tree-inset-3";
const TREE_FIRST_CELL = "tree-inset-3 tree-guide-3 cards:bg-none cards:ps-0";

/** Scroll container, column widths and header. The explicit roles survive the card layout. */
export function JobsTable(props: {
  readonly id?: string;
  readonly hidden?: boolean;
  readonly children: ReactNode;
}): ReactElement {
  return (
    <div className="ops-scroll" id={props.id} hidden={props.hidden}>
      <table className={styles.opsJobsTable} role="table">
        <colgroup>
          {JOB_COLUMNS.map((column) => (
            <col key={column.key} className={column.className} />
          ))}
        </colgroup>
        <thead role="rowgroup">
          <tr role="row">
            {JOB_COLUMNS.map((column) => (
              <th
                key={column.key}
                scope="col"
                role="columnheader"
                className={column.className}
                data-col={column.key}
              >
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">{props.children}</tbody>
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
      <span key="result" className={styles.opsJobResult} role="status">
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
        styles.opsJobRow,
        ROW_TONE_CLASS[row.tone],
        ended === true && styles.opsJobSuccess,
        ended === false && styles.opsJobEnded,
        tree !== undefined && TREE_ROW,
        tree?.hidden === true && "hidden",
      )}
      data-parent-org={tree?.org}
      data-parent-repo={tree?.repo}
      data-running-job={row.state === "running" ? row.key : undefined}
    >
      {jobCells(row, conclusion).map((cell, index) => {
        const column = JOB_COLUMNS[index];
        const treeClass = index === 0 ? TREE_FIRST_CELL : undefined;
        return (
          <td
            key={column?.key ?? index}
            role="cell"
            data-col={column?.key}
            className={tree === undefined ? column?.className : treeClass}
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
}): ReactElement {
  return (
    <JobsTable>
      {props.rows.map((row) => (
        <JobRow key={row.key} row={row} conclusion={props.completed.get(row.key)} />
      ))}
    </JobsTable>
  );
}
