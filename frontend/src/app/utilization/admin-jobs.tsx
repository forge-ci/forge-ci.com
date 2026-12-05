// The admin droplet's block in the runner summary: counts, and a details dialog.
import type { ReactElement } from "react";

import { DANGER_TEXT, HOST_NOTE, SMALL_BUTTON, TILE_LABEL } from "../ui/dashboard";
import type { AdminView } from "./runner-summary-model";

const INVENTORY_ID = "admin-job-inventory";
const TITLE_ID = "admin-job-inventory-title";

function Inventory({ admin }: { readonly admin: AdminView }): ReactElement {
  return (
    <div
      id={INVENTORY_ID}
      className="m-auto box-border max-h-[min(32rem,calc(100%-2rem))] w-[min(36rem,calc(100%-2rem))] overflow-auto rounded-lg border border-line bg-surface p-4 text-inherit [box-shadow:var(--shadow-dialog)]"
      popover="auto"
      role="dialog"
      aria-labelledby={TITLE_ID}
    >
      <div className="flex items-center justify-between gap-3">
        <h3 id={TITLE_ID} className="m-0 text-[15px] font-bold">
          Admin droplet details
        </h3>
        <button
          type="button"
          className={SMALL_BUTTON}
          aria-label="Close details"
          popoverTarget={INVENTORY_ID}
          popoverTargetAction="hide"
          // The browser focuses this button when the popover opens. React's
          // `autoFocus` would focus on mount instead, so set the attribute.
          ref={(node) => {
            node?.setAttribute("autofocus", "");
          }}
        >
          Close
        </button>
      </div>
      <div className="wrap-anywhere">
        {/* A failed line is not red: the old stylesheet never showed it red, and this keeps that. */}
        {admin.lines.map((line) => (
          <p key={line.text} className={`${HOST_NOTE} text-ink-secondary`}>
            {line.text}
          </p>
        ))}
        {admin.runs.length > 0 && (
          <>
            <h4 className={`mx-0 mt-[0.65rem] mb-0 font-bold ${TILE_LABEL}`}>Last runs</h4>
            <ul className="mx-0 mt-[0.25rem] mb-0 list-disc ps-[1.25rem] text-[12px] wrap-anywhere">
              {admin.runs.map((run) => (
                <li key={run.text} className={run.failed ? DANGER_TEXT : undefined}>
                  {run.text}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}

/** Counts, snapshot age and the button that opens the details dialog. */
export function AdminJobs({ admin }: { readonly admin: AdminView }): ReactElement {
  return (
    <div>
      <dl className="mx-0 mt-2 mb-0 grid grid-cols-[repeat(4,minmax(0,1fr))] gap-1.5">
        {admin.counts.map(([label, value]) => (
          <div key={label}>
            <dt className={TILE_LABEL}>{label}</dt>
            <dd
              className={`m-0 text-[12px] whitespace-nowrap tabular-nums ${label === "Failed" && admin.hasFailed ? DANGER_TEXT : ""}`}
            >
              {value}
            </dd>
          </div>
        ))}
      </dl>
      <p className={`${HOST_NOTE} text-ink-secondary`}>{admin.freshness}</p>
      <button type="button" className={SMALL_BUTTON} popoverTarget={INVENTORY_ID}>
        View details
      </button>
      <Inventory admin={admin} />
    </div>
  );
}
