// A made-up `/api/janitor` answer for browser tests: never shown outside them.
import type { JanitorCondition, JanitorSummary } from "../janitor/model";

export const JANITOR_NOW = 1_798_228_000;

function condition(changes: Partial<JanitorCondition>): JanitorCondition {
  return {
    kind: "ownerless_layer",
    id: "layer-3f2a9c",
    owner: "job 9003",
    state: "open",
    since: JANITOR_NOW - 36_000,
    last_change_at: JANITOR_NOW - 600,
    created_at: JANITOR_NOW - 43_200,
    last_used_at: JANITOR_NOW - 36_600,
    size_bytes: 7_400_000_000,
    action: null,
    result: null,
    directive_id: null,
    extra: {},
    status: "open",
    closed_at: null,
    current: true,
    ...changes,
  };
}

export const janitorSummary: JanitorSummary = {
  now: JANITOR_NOW,
  open_conditions: 3,
  hosts: [
    {
      host: "dell-a",
      label: "Host A",
      status: "reporting",
      last_pass_at: JANITOR_NOW - 30,
      last_contact_at: JANITOR_NOW - 2,
      conditions_known: true,
      omitted_conditions: 0,
      exceptions: [
        {
          id: "C2",
          scope: "host",
          reason: "swap device not yet moved",
          ends_at: JANITOR_NOW + 8 * 86_400,
          extensions: 1,
        },
      ],
      extra: { processes_read: "1810", processes_unreadable: "2" },
      conditions: [
        condition({}),
        condition({
          kind: "leaked_volume",
          id: "volume-77",
          owner: null,
          since: null,
          created_at: null,
          last_used_at: null,
          size_bytes: null,
          extra: { mood: "grim" },
        }),
        condition({
          kind: "untouched_cache",
          id: "cache-81bd02",
          state: "solved",
          action: "evict",
          result: "freed",
          status: "healed",
          closed_at: JANITOR_NOW - 900,
        }),
        condition({
          id: "layer-11",
          status: "ended",
          closed_at: JANITOR_NOW - 1800,
          current: false,
        }),
      ],
    },
    {
      host: "dell-b",
      label: "Host B",
      status: "silent",
      last_pass_at: JANITOR_NOW - 7200,
      last_contact_at: JANITOR_NOW - 3,
      conditions_known: false,
      omitted_conditions: 0,
      exceptions: null,
      extra: {},
      conditions: [
        condition({
          kind: "janitor_silent",
          id: "janitor",
          owner: null,
          state: null,
          since: JANITOR_NOW - 7200,
          created_at: null,
          last_used_at: null,
          size_bytes: null,
        }),
      ],
    },
    {
      host: "dell-c",
      label: "Host C",
      status: "off",
      last_pass_at: JANITOR_NOW - 30_000,
      last_contact_at: JANITOR_NOW - 30_000,
      conditions_known: false,
      omitted_conditions: 0,
      exceptions: [],
      extra: {},
      conditions: [],
    },
    {
      host: "dell-d",
      label: "Host D",
      status: "unknown",
      last_pass_at: null,
      last_contact_at: null,
      conditions_known: false,
      omitted_conditions: 0,
      exceptions: null,
      extra: {},
      conditions: [],
    },
  ],
};
