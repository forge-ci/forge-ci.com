// Static dashboard chrome: the page header, the time window control and the footer.
import type { ReactElement } from "react";

import { cn } from "../cn";

export interface HeaderProps {
  /** How fresh the page is, in words. */
  readonly freshness: string;
  /** A newer build is deployed; offer a reload. */
  readonly updateAvailable: boolean;
  readonly paused: boolean;
  /** Whether the live stream is connected. */
  readonly connected: boolean;
  readonly onTogglePause: () => void;
  readonly onReload: () => void;
}

export function Header(props: HeaderProps): ReactElement {
  const { connected, paused } = props;
  return (
    <>
      <div>
        <h1>forge-ci</h1>
        <p className="subtitle">GitHub Actions and runner fleet</p>
      </div>
      <nav className="dashboard-actions" aria-label="Dashboard actions">
        <span className="freshness" aria-live="off">
          {props.freshness}
        </span>
        <button
          type="button"
          className="update-reload"
          hidden={!props.updateAvailable}
          onClick={props.onReload}
        >
          Update available · Reload
        </button>
        <button
          type="button"
          className="pause-toggle"
          aria-pressed={paused}
          onClick={props.onTogglePause}
        >
          {paused ? "Resume updates" : "Pause updates"}
        </button>
        <span className={cn("pill", connected ? "status-live" : "status-stale")}>
          <span className="status-icon">{connected ? "●" : "▲"}</span>
          <span>{connected ? "Streaming" : "Reconnecting…"}</span>
        </span>
        <a href="/v2">Run explorer</a>
        <a href="/soldr/pair">Connect Soldr</a>
        <form method="post" action="/logout">
          <button type="submit">Sign out</button>
        </form>
      </nav>
    </>
  );
}

export interface TimeWindow {
  readonly label: string;
  readonly seconds: number;
}

/** How much history the charts show. */
export function WindowControl(props: {
  readonly windows: readonly TimeWindow[];
  readonly seconds: number;
  readonly onSelect: (seconds: number) => void;
}): ReactElement {
  return (
    <>
      <span className="controls-label">Window</span>
      <div className="segmented" role="group" aria-label="Time window">
        {props.windows.map((window) => (
          <button
            key={window.seconds}
            type="button"
            aria-pressed={window.seconds === props.seconds}
            onClick={() => {
              props.onSelect(window.seconds);
            }}
          >
            {window.label}
          </button>
        ))}
      </div>
    </>
  );
}

export function Footer(): ReactElement {
  return (
    <>
      <span>Host agents push metrics every 5s · GitHub Actions sync runs separately. </span>
      <a href="https://github.com/forge-ci/forge-ci.com" rel="noopener">
        Source
      </a>
    </>
  );
}

/** Heading of the drawer that holds the CPU timing charts. */
export function CpuDrawerHead({ onClose }: { readonly onClose: () => void }): ReactElement {
  return (
    <>
      <div>
        <h2>CPU timing breakdown</h2>
        <p className="chart-desc">
          Per-core peak busy %, system & kernel overhead, on-CPU execution, I/O wait, and steal
          time.
        </p>
      </div>
      <button
        type="button"
        className="cpu-timing-close"
        data-cpu-timing-close="true"
        onClick={onClose}
      >
        Hide CPU timing
      </button>
    </>
  );
}
