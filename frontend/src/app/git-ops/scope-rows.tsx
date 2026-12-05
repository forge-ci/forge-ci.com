// Rows of the By-host table: org header, repo header and job, in that nesting.
//
// Indentation is the `tree-inset-<depth>` utility from tailwind.css (16px per
// level, #144). On narrow screens a job row becomes a card, so the inset moves
// from the first cell to the row; that is the `cards:` half of each pair.
import type { ReactElement, ReactNode } from "react";

import { ENHANCED_COLUMNS, ROW_TONE_CLASS } from "../../git-ops-rows";
import type { EnhancedJobRowView } from "../../git-ops-view";
import styles from "../../git-ops.module.css";
import { cn } from "../cn";
import { ActionsCell, JobCell, RunnerCell, RuntimeCell, StepCell } from "./job-cells";

const ORG_DEPTH = "tree-inset-1";
const REPO_DEPTH = "tree-inset-2";
const JOB_ROW = "cards:tree-inset-3";
const JOB_FIRST_CELL = "tree-inset-3 tree-guide-3 cards:bg-none cards:ps-0";

const TOGGLE =
  "group flex w-full cursor-pointer flex-wrap items-center gap-2 border-0 bg-transparent py-1.5 pe-3 " +
  "text-start text-inherit [font:inherit] hover:bg-ink/5 " +
  "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-series-1";
const CARET =
  "inline-block text-ink-secondary transition-transform duration-120 ease-[ease] " +
  "group-aria-expanded:rotate-90";
const NAME = "text-[0.84rem] tracking-[0.01em] text-ink";
const LANE =
  "rounded-[5px] border border-line bg-surface px-1.5 text-[0.75rem] text-ink-secondary tabular-nums";
const SUBHEAD_CELL = "border-b border-b-line p-0 shadow-none";

export function CountPill({ count }: { readonly count: number }): ReactElement {
  return <span className={styles.opsHostCount}>{`${String(count)} running`}</span>;
}

/** An org or repo header row. The whole row is one toggle button (#145). */
export function SubheadRow(props: {
  readonly level: "org" | "repo";
  readonly id?: string;
  readonly groupKey: string;
  readonly label: string;
  readonly open: boolean;
  readonly hidden: boolean;
  readonly controls: readonly string[];
  readonly data: Readonly<Record<`data-${string}`, string>>;
  readonly onToggle: (open: boolean) => void;
  readonly children: ReactNode;
}): ReactElement {
  const org = props.level === "org";
  return (
    <tr
      {...props.data}
      id={props.id}
      role="row"
      hidden={props.hidden}
      className={cn(props.hidden ? "hidden" : "cards:block", "cards:p-0 cards:shadow-none")}
    >
      <td
        colSpan={ENHANCED_COLUMNS.length}
        role="cell"
        className={cn(SUBHEAD_CELL, org ? "bg-tree-org" : "bg-tree-repo")}
      >
        <button
          type="button"
          className={cn(TOGGLE, org ? ORG_DEPTH : REPO_DEPTH)}
          data-ops-action={org ? "org-subgroup-toggle" : "repo-subgroup-toggle"}
          data-group-key={props.groupKey}
          aria-expanded={props.open}
          aria-controls={props.controls.join(" ")}
          onClick={() => {
            props.onToggle(!props.open);
          }}
        >
          <span className={CARET} aria-hidden="true">
            ▸
          </span>
          <strong className={NAME}>{props.label}</strong>
          {props.children}
        </button>
      </td>
    </tr>
  );
}

export function OrgLane(props: {
  readonly label: string;
  readonly tooltip: string | null;
}): ReactElement {
  return (
    <span className={LANE} title={props.tooltip ?? undefined}>
      {props.label}
    </span>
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

export function JobRow(props: {
  readonly id: string;
  readonly row: EnhancedJobRowView;
  readonly org: string;
  readonly repo: string;
  readonly hidden: boolean;
  /** Set once the job has finished and the row is about to leave. */
  readonly conclusion: string | undefined;
}): ReactElement {
  const { row, conclusion } = props;
  const ended = conclusion === undefined ? null : conclusion === "success";
  return (
    <tr
      id={props.id}
      role="row"
      hidden={props.hidden}
      className={cn(
        styles.opsJobRow,
        ROW_TONE_CLASS[row.tone],
        ended === true && styles.opsJobSuccess,
        ended === false && styles.opsJobEnded,
        JOB_ROW,
        props.hidden && "hidden",
      )}
      data-parent-org={props.org}
      data-parent-repo={props.repo}
      data-running-job={row.state === "running" ? row.key : undefined}
    >
      {jobCells(row, conclusion).map((cell, index) => (
        <td
          key={ENHANCED_COLUMNS[index]?.key ?? index}
          role="cell"
          data-col={ENHANCED_COLUMNS[index]?.key}
          className={index === 0 ? JOB_FIRST_CELL : undefined}
        >
          {cell}
        </td>
      ))}
    </tr>
  );
}
