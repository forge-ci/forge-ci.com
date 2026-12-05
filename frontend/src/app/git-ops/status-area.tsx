// The line above the KPI cards: loading and error messages, and warnings about
// the feed (stale repositories, a stale collector, missing host capacity).
import type { ReactElement } from "react";

import styles from "../../git-ops.module.css";
import type { JobsFeed } from "../../git-ops/schemas";
import { buildStatusNotices } from "../../git-ops/state";

export type StatusAreaProps =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "feed";
      readonly feed: JobsFeed;
      readonly onFilterRepo: (repo: string) => void;
    };

/** Notices other than the stale-repository one, which gets its own banner. */
function otherNotices(feed: JobsFeed): string[] {
  return buildStatusNotices(feed).filter(
    (notice) => !notice.includes("repositories have stale or incomplete data"),
  );
}

/** True when the area has nothing to say and should be hidden. */
export function isStatusAreaEmpty(props: StatusAreaProps): boolean {
  return (
    props.kind === "feed" &&
    props.feed.limited_repositories.length === 0 &&
    otherNotices(props.feed).length === 0
  );
}

function StaleRepositories(props: {
  readonly feed: JobsFeed;
  readonly onFilterRepo: (repo: string) => void;
}): ReactElement {
  const limited = [...props.feed.limited_repositories].sort((a, b) => a.localeCompare(b));
  const count = String(limited.length);
  return (
    <div className={styles.opsStaleBanner} role="status">
      <div className={styles.opsStaleBannerHead}>
        <span className={styles.opsStaleBannerIcon} aria-hidden="true">
          ▲
        </span>
        <span className={styles.opsStaleBannerText}>
          {`${count} of ${String(props.feed.repositories.length)} repositories have stale or incomplete data. Counts and wait ages may include outdated snapshots.`}
        </span>
      </div>
      <details className={styles.opsStaleBannerDetails}>
        <summary
          className={styles.opsStaleBannerToggle}
        >{`Affected repositories (${count})`}</summary>
        <div className={styles.opsStaleRepoList}>
          {limited.map((repo) => (
            <button
              key={repo}
              type="button"
              className={styles.opsStaleRepoChip}
              title={`Filter jobs to ${repo}`}
              onClick={() => {
                props.onFilterRepo(repo);
              }}
            >
              {repo}
            </button>
          ))}
        </div>
      </details>
    </div>
  );
}

export function StatusArea(props: StatusAreaProps): ReactElement | null {
  if (props.kind === "loading") return <p>Loading GitHub Actions jobs…</p>;
  if (props.kind === "error") {
    return (
      <p className={styles.opsStatus} role="status">
        {props.message}
      </p>
    );
  }
  const notices = otherNotices(props.feed);
  return (
    <>
      {props.feed.limited_repositories.length > 0 && (
        <StaleRepositories key="stale" feed={props.feed} onFilterRepo={props.onFilterRepo} />
      )}
      {notices.length > 0 && (
        <p key="notices" className={styles.opsStatus} role="status">
          {notices.join(" ")}
        </p>
      )}
    </>
  );
}
