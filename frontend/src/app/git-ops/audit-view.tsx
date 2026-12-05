// Git Ops "Audit": per-repository metrics and the runner event history, with
// one search box that filters both.
import type { ReactElement } from "react";

import type { GitOpsHistoryFeed } from "../../git-ops/schemas";
import { formatClock, formatDateTimeTooltip, fromUnixSeconds } from "../../time";
import { cn } from "../cn";
import { FILTER_INPUT, FILTERS, SCROLL } from "../ui/dashboard";
import {
  DEFAULT_EVENTS_LIMIT,
  formatEventsFooterNote,
  formatEventsToggleLabel,
  MAX_ALL_EVENTS,
  repositoryMetrics,
  type Coverage,
  type ResolvedRunnerEvent,
} from "./audit-model";
import { styles } from "./styles";

export interface AuditViewProps {
  /** The last feed that loaded, or null before the first one. */
  readonly feed: GitOpsHistoryFeed | null;
  /** When the feed was captured, in Unix seconds. Ages are measured from it. */
  readonly nowS: number;
  /** Every runner event in the feed, matched to its repository, newest first. */
  readonly events: readonly ResolvedRunnerEvent[];
  /** The search text as typed. */
  readonly term: string;
  readonly showAllEvents: boolean;
  /** Shown when a load or refresh failed. */
  readonly alert: string | null;
  readonly onSearch: (term: string) => void;
  readonly onToggleAllEvents: () => void;
  readonly onRetry: () => void;
}

const COVERAGE: Readonly<Record<Coverage, readonly [className: string, label: string]>> = {
  current: [styles.coverageCurrent, "Current"],
  partial: [styles.coveragePartial, "Partial"],
  stale: [styles.coverageStale, "Stale"],
};

function Table(props: {
  readonly headers: readonly string[];
  readonly children: ReactElement[];
}): ReactElement {
  return (
    <div className={SCROLL} data-ui="scroll">
      <table className={styles.table}>
        <thead>
          <tr>
            {props.headers.map((label) => (
              <th key={label} scope="col" className={styles.cell}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{props.children}</tbody>
      </table>
    </div>
  );
}

const REPOSITORY_HEADERS = [
  "Repository",
  "Running",
  "Waiting",
  "Dell",
  "Completed",
  "Failed",
  "p95 runtime",
  "Coverage",
];

function RepositoryTable(props: {
  readonly feed: GitOpsHistoryFeed;
  readonly nowS: number;
  readonly term: string;
}): ReactElement {
  const repositories = (props.feed.actions?.repositories ?? []).filter(
    (repo) => props.term === "" || repo.name.toLowerCase().includes(props.term),
  );
  if (repositories.length === 0)
    return <p className={styles.paragraph}>No repositories match the current filter.</p>;
  return (
    <Table headers={REPOSITORY_HEADERS}>
      {repositories.map((repo) => {
        const row = repositoryMetrics(repo, props.nowS);
        const [coverageClass, coverageLabel] = COVERAGE[row.coverage];
        return (
          <tr key={row.name} className={styles.row}>
            <td className={styles.cell}>
              <a
                className={styles.link}
                href={`https://github.com/${row.name}/actions`}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`GitHub Actions for ${row.name}`}
              >
                {row.name}
              </a>
            </td>
            <td className={styles.cell}>{row.running}</td>
            <td className={styles.cell}>{row.waiting}</td>
            <td className={styles.cell}>{row.dell}</td>
            <td className={styles.cell}>{row.completed}</td>
            <td className={styles.cell}>{row.failed}</td>
            <td className={styles.cell}>{row.p95Runtime}</td>
            <td className={styles.cell}>
              <span className={`${styles.coveragePill} ${coverageClass}`}>{coverageLabel}</span>
            </td>
          </tr>
        );
      })}
    </Table>
  );
}

const EVENT_HEADERS = ["Time", "Repository", "Host", "Runner", "Job", "Event"];

function EventsTable(props: {
  readonly events: readonly ResolvedRunnerEvent[];
  readonly term: string;
}): ReactElement {
  if (props.events.length === 0) {
    return (
      <p className={styles.paragraph}>
        {props.term === ""
          ? "Waiting for lifecycle events from the runners."
          : "No runner events match the current filter."}
      </p>
    );
  }
  return (
    <Table headers={EVENT_HEADERS}>
      {props.events.map(({ event, repo }, index) => {
        const observedMs = fromUnixSeconds(event.observed_at);
        return (
          // Event ids are optional in the feed, so the position completes the key.
          <tr key={`${event.id}:${String(index)}`} className={styles.row}>
            <td className={styles.cell}>
              <span title={formatDateTimeTooltip(observedMs)}>{formatClock(observedMs)}</span>
            </td>
            <td className={styles.cell}>{repo}</td>
            <td className={styles.cell}>{event.host}</td>
            <td className={styles.cell}>{event.runner}</td>
            <td className={styles.cell}>{event.job}</td>
            <td className={styles.cell}>
              {event.result === null ? event.phase : `${event.phase} · ${event.result}`}
            </td>
          </tr>
        );
      })}
    </Table>
  );
}

function statusText(props: AuditViewProps): string {
  if (props.feed !== null) {
    return "Recent history samples up to 12 completed workflow runs per repository in the last 24 hours.";
  }
  return props.alert === null ? "Loading GitOps history…" : "";
}

function Sections(props: AuditViewProps & { readonly feed: GitOpsHistoryFeed }): ReactElement {
  const term = props.term.trim().toLowerCase();
  const matching =
    term === "" ? props.events : props.events.filter((entry) => entry.searchText.includes(term));
  const limit = props.showAllEvents ? MAX_ALL_EVENTS : DEFAULT_EVENTS_LIMIT;
  return (
    <>
      <section>
        <h3 className={styles.h3}>Repository metrics</h3>
        <div>
          <RepositoryTable feed={props.feed} nowS={props.nowS} term={term} />
        </div>
      </section>
      <section>
        <h3 className={styles.h3}>Runner event history</h3>
        <div>
          <EventsTable events={matching.slice(0, limit)} term={term} />
        </div>
        <div className={styles.auditFooter}>
          {matching.length > DEFAULT_EVENTS_LIMIT && (
            <>
              <span className={styles.status}>
                {formatEventsFooterNote(matching.length, props.showAllEvents)}
              </span>
              <button type="button" className={styles.control} onClick={props.onToggleAllEvents}>
                {formatEventsToggleLabel(matching.length, props.showAllEvents)}
              </button>
            </>
          )}
        </div>
      </section>
    </>
  );
}

export function AuditView(props: AuditViewProps): ReactElement {
  const { feed, alert } = props;
  return (
    <>
      <p className={styles.statusLine} role="status">
        {statusText(props)}
      </p>
      <div
        className={cn(styles.alert, alert === null ? "hidden" : "flex")}
        role="alert"
        hidden={alert === null}
      >
        <span>{alert ?? ""}</span>
        <button type="button" className={styles.control} onClick={props.onRetry}>
          Retry
        </button>
      </div>
      <div className={FILTERS} hidden={feed === null}>
        <input
          type="search"
          className={`${styles.control} ${FILTER_INPUT}`}
          placeholder="Filter repositories and runner events…"
          aria-label="Filter audit repositories and events"
          maxLength={120}
          onInput={(event) => {
            props.onSearch(event.currentTarget.value);
          }}
        />
      </div>
      {feed !== null && <Sections {...props} feed={feed} />}
    </>
  );
}
