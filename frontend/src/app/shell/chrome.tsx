// Static dashboard chrome: the page header, the time window control and the footer.
import type { ReactElement } from "react";

import {
  ACTION_BUTTON,
  ACTION_LINK,
  ACTIONS,
  CHART_DESC,
  CONTROLS_LABEL,
  CPU_CLOSE,
  FOOTER_LINK,
  FRESHNESS,
  H1,
  H2,
  PILL,
  SEGMENTED,
  SEGMENTED_BUTTON,
  STATUS_ICON,
  SUBTITLE,
  UPDATE_BUTTON,
} from "../ui/dashboard";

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
        <h1 className={H1}>forge-ci</h1>
        <p className={SUBTITLE}>GitHub Actions and runner fleet</p>
      </div>
      <nav className={ACTIONS} aria-label="Dashboard actions">
        <span className={FRESHNESS} data-ui="freshness" aria-live="off">
          {props.freshness}
        </span>
        <button
          type="button"
          className={UPDATE_BUTTON}
          data-ui="reload"
          hidden={!props.updateAvailable}
          onClick={props.onReload}
        >
          Update available · Reload
        </button>
        <button
          type="button"
          className={ACTION_BUTTON}
          aria-pressed={paused}
          onClick={props.onTogglePause}
        >
          {paused ? "Resume updates" : "Pause updates"}
        </button>
        <span className={PILL} data-ui="connection" data-status={connected ? "live" : "stale"}>
          <span className={STATUS_ICON[connected ? "live" : "stale"]}>{connected ? "●" : "▲"}</span>
          <span>{connected ? "Streaming" : "Reconnecting…"}</span>
        </span>
        <a className={ACTION_LINK} href="/v2">
          Run explorer
        </a>
        <a className={ACTION_LINK} href="/soldr/pair">
          Connect Soldr
        </a>
        <form method="post" action="/logout">
          <button type="submit" className={ACTION_BUTTON}>
            Sign out
          </button>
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
      <span className={CONTROLS_LABEL}>Window</span>
      <div className={SEGMENTED} role="group" aria-label="Time window">
        {props.windows.map((window) => (
          <button
            key={window.seconds}
            type="button"
            className={SEGMENTED_BUTTON}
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
      <a className={FOOTER_LINK} href="https://github.com/forge-ci/forge-ci.com" rel="noopener">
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
        <h2 className={H2}>CPU timing breakdown</h2>
        <p className={CHART_DESC}>
          Per-core peak busy %, system & kernel overhead, on-CPU execution, I/O wait, and steal
          time.
        </p>
      </div>
      <button type="button" className={CPU_CLOSE} data-cpu-timing-close="true" onClick={onClose}>
        Hide CPU timing
      </button>
    </>
  );
}
