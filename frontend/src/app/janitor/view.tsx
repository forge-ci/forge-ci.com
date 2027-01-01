// The "Warnings" tab: what each host's janitor found, and whether it is still looking.
import { type ReactElement, useEffect, useState } from "react";

import { fetchValidatedJson } from "../../api-validate";
import { AsyncLoop } from "../../async-runtime";
import { bytes } from "../../format";
import { CARD, DANGER_TEXT, EMPTY, EMPTY_FAILED, H2, PILL } from "../ui/dashboard";
import {
  ago,
  at,
  daysLeft,
  duration,
  extraText,
  HOST_STATUS,
  hostFacts,
  isAboutHandles,
  type JanitorCondition,
  type JanitorHost,
  janitorSchema,
  type JanitorSummary,
  kindText,
} from "./model";

const ACTIVE_POLL_MS = 5000;
const IDLE_POLL_MS = 30_000;

const STATUS_MARKS: Readonly<
  Record<JanitorHost["status"], { readonly icon: string; readonly tone: string }>
> = {
  reporting: { icon: "●", tone: "text-good" },
  silent: { icon: "✖", tone: "text-danger-ink" },
  off: { icon: "○", tone: "text-ink-muted" },
  unknown: { icon: "?", tone: "text-ink-muted" },
};

const SECTIONS = [
  ["open", "Open"],
  ["healed", "Healed"],
  ["ended", "Ended"],
] as const;

const FACTS = "m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-[13px]";
const TERM = "text-ink-secondary";
const VALUE = "m-0 text-right tabular-nums wrap-anywhere";
const NOTE = "m-0 text-[12px] text-ink-secondary";

function Fact(props: { readonly term: string; readonly value: string }): ReactElement {
  return (
    <>
      <dt className={TERM}>{props.term}</dt>
      <dd className={VALUE}>{props.value}</dd>
    </>
  );
}

function ConditionItem({
  item,
  now,
}: {
  readonly item: JanitorCondition;
  readonly now: number;
}): ReactElement {
  const title = kindText(item.kind);
  return (
    <li
      className="flex min-w-0 flex-col gap-1 border-t border-grid pt-2"
      data-condition={item.status}
      aria-label={`${title}: ${item.id}`}
    >
      <strong className={`text-[13px] ${item.status === "open" ? DANGER_TEXT : ""}`}>
        {title}
      </strong>
      {!item.current && item.status === "open" && (
        <p className={NOTE}>Last known state: the host does not list it now.</p>
      )}
      <dl className={FACTS}>
        <Fact term="Object" value={item.id} />
        <Fact term="Owner" value={item.owner ?? "unknown"} />
        <Fact term="Since" value={at(item.since)} />
        {item.closed_at !== null && <Fact term="Closed" value={at(item.closed_at)} />}
        <Fact
          term="Age"
          value={item.created_at === null ? "unknown" : duration(now - item.created_at)}
        />
        {!isAboutHandles(item.kind) && (
          <>
            <Fact term="Last used" value={ago(item.last_used_at, now)} />
            <Fact
              term="Size"
              value={item.size_bytes === null ? "unknown" : bytes(item.size_bytes)}
            />
            <Fact term="State" value={item.state ?? "unknown"} />
            <Fact term="Action" value={item.action ?? "none reported"} />
            <Fact term="Result" value={item.result ?? "none reported"} />
          </>
        )}
        {Object.entries(item.extra).map(([key, value]) => (
          <Fact key={key} term={extraText(key)} value={value} />
        ))}
      </dl>
    </li>
  );
}

function Exceptions({
  host,
  now,
}: {
  readonly host: JanitorHost;
  readonly now: number;
}): ReactElement {
  if (host.exceptions === null) return <p className={NOTE}>Dated exceptions: unknown</p>;
  if (host.exceptions.length === 0) return <p className={NOTE}>Dated exceptions: none listed</p>;
  return (
    <div className="text-[12px]">
      <p className={NOTE}>Dated exceptions</p>
      <ul className="m-0 list-none p-0" aria-label={`Exceptions on ${host.label}`}>
        {host.exceptions.map((entry, index) => (
          <li key={`${entry.id ?? "?"}:${String(index)}`} className="wrap-anywhere">
            {entry.id ?? "unknown id"}, {daysLeft(entry.ends_at, now)}
            {entry.reason === null ? "" : `: ${entry.reason}`}
          </li>
        ))}
      </ul>
    </div>
  );
}

function HostCard({
  host,
  now,
}: {
  readonly host: JanitorHost;
  readonly now: number;
}): ReactElement {
  const mark = STATUS_MARKS[host.status];
  const facts = hostFacts(host.extra);
  return (
    <li className={`${CARD} flex min-w-0 flex-col gap-2`} aria-label={host.label}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{host.label}</strong>
        <span className={PILL} data-janitor={host.status}>
          <span className={mark.tone} aria-hidden="true">
            {mark.icon}
          </span>
          {HOST_STATUS[host.status]}
        </span>
      </div>
      <p className={NOTE}>Last complete pass: {ago(host.last_pass_at, now)}</p>
      {host.status === "off" && (
        <p className={NOTE}>
          Out of contact for{" "}
          {host.last_contact_at === null ? "an unknown time" : duration(now - host.last_contact_at)}
        </p>
      )}
      {host.status !== "reporting" && (
        <p className={NOTE}>Problems on this host may be missing from this list.</p>
      )}
      {SECTIONS.map(([status, label]) => {
        const items = host.conditions.filter((item) => item.status === status);
        if (items.length === 0) {
          if (status !== "open") return null;
          return (
            <p key={status} className={NOTE}>
              {host.status === "reporting" && host.conditions_known
                ? "No open condition."
                : "Open conditions: unknown"}
            </p>
          );
        }
        const list = (
          <ul
            className="m-0 flex list-none flex-col gap-2 p-0"
            aria-label={`${label} on ${host.label}`}
          >
            {items.map((item) => (
              <ConditionItem key={`${item.kind}:${item.id}`} item={item} now={now} />
            ))}
          </ul>
        );
        return status === "open" ? (
          <div key={status}>{list}</div>
        ) : (
          <details key={status} className="text-[13px]">
            <summary className="cursor-pointer text-ink-secondary">
              {label} ({String(items.length)})
            </summary>
            <div className="mt-2">{list}</div>
          </details>
        );
      })}
      <Exceptions host={host} now={now} />
      {facts.length > 0 && (
        <dl className={FACTS} aria-label={`Last pass on ${host.label}`}>
          {facts.map(([term, value]) => (
            <Fact key={term} term={term} value={value} />
          ))}
        </dl>
      )}
      {host.omitted_conditions > 0 && (
        <p className={NOTE}>{String(host.omitted_conditions)} more conditions were not sent.</p>
      )}
    </li>
  );
}

export interface JanitorProps {
  /** Whether the tab is on screen: it is polled slower when it is not. */
  readonly isActive: () => boolean;
  readonly onOpen: (count: number) => void;
}

export function JanitorPanel({ isActive, onOpen }: JanitorProps): ReactElement {
  const [data, setData] = useState<JanitorSummary | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    // Off screen the first request waits: it only feeds the tab's count.
    let fetchedAt = isActive() ? 0 : Date.now();
    const loop = new AsyncLoop({
      intervalMs: 1000,
      immediate: true,
      run: async (signal): Promise<void> => {
        const due = isActive() ? ACTIVE_POLL_MS : IDLE_POLL_MS;
        if (Date.now() - fetchedAt < due) return;
        fetchedAt = Date.now();
        const next = await fetchValidatedJson("/api/janitor", janitorSchema, { signal });
        setData(next);
        setFailed(false);
        onOpen(next.open_conditions);
      },
      onError: (): void => {
        setFailed(true);
      },
    });
    return (): void => {
      loop.dispose();
    };
  }, [isActive, onOpen]);

  return (
    <div data-ui="janitor">
      {failed && <p className={EMPTY_FAILED}>The warnings could not be loaded.</p>}
      {data === null ? (
        !failed && <p className={EMPTY}>Loading the warnings…</p>
      ) : (
        <>
          <h2 className={`${H2} mb-2`}>Warnings by host</h2>
          {data.hosts.length === 0 && <p className={EMPTY}>No host is configured.</p>}
          <ul
            className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))] items-start gap-3 p-0"
            aria-label="Warnings by host"
          >
            {data.hosts.map((host) => (
              <HostCard key={host.host} host={host} now={data.now} />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
