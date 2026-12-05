// The admin droplet's block in the runner summary: counts, and a details dialog.
import type { ReactElement } from "react";

import { cn } from "../cn";
import type { AdminView } from "./runner-summary-model";

const INVENTORY_ID = "admin-job-inventory";
const TITLE_ID = "admin-job-inventory-title";

function Inventory({ admin }: { readonly admin: AdminView }): ReactElement {
  return (
    <div
      id={INVENTORY_ID}
      className="admin-inventory"
      popover="auto"
      role="dialog"
      aria-labelledby={TITLE_ID}
    >
      <div className="admin-inventory-header">
        <h3 id={TITLE_ID}>Admin droplet details</h3>
        <button
          type="button"
          className="admin-details-button"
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
      <div className="admin-job-details">
        {admin.lines.map((line) => (
          <p key={line.text} className={cn("host-lanes", line.failed && "admin-failed")}>
            {line.text}
          </p>
        ))}
        {admin.runs.length > 0 && (
          <>
            <h4 className="tile-label">Last runs</h4>
            <ul className="admin-runs">
              {admin.runs.map((run) => (
                <li key={run.text} className={run.failed ? "admin-failed" : undefined}>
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
    <div className="admin-jobs">
      <dl className="admin-job-counts">
        {admin.counts.map(([label, value]) => (
          <div key={label}>
            <dt className="tile-label">{label}</dt>
            <dd className={label === "Failed" && admin.hasFailed ? "admin-failed" : undefined}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
      <p className="host-lanes admin-jobs-age">{admin.freshness}</p>
      <button type="button" className="admin-details-button" popoverTarget={INVENTORY_ID}>
        View details
      </button>
      <Inventory admin={admin} />
    </div>
  );
}
