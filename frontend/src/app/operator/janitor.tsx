// "Artifact Cache Janitor": the cache's status, a dry-run sweep and a confirmed live sweep.
import { useRef, type ReactElement } from "react";
import { flushSync } from "react-dom";
import * as v from "valibot";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";

import {
  computeR2Budget,
  computeSpoolUsage,
  fetchArtifactCacheStatus,
  parseJanitorSweepResult,
  type JanitorSweepResult,
} from "../../artifacts";
import { errorLines, errorMessage, operatorApi } from "./api";
import { ErrorList } from "./error-list";
import { Button, H2, P, Section } from "../ui/document";

export interface JanitorState {
  readonly status: string;
  /** The cache is configured and not online. */
  readonly degraded: boolean;
  readonly sweeping: boolean;
  /** The live sweep is waiting to be confirmed. */
  readonly confirming: boolean;
  readonly errors: readonly string[];
  /** The last sweep's counts, or a progress message while one runs. */
  readonly result: JanitorSweepResult | string;
  readonly loadStatus: () => Promise<void>;
  readonly setConfirming: (confirming: boolean) => void;
  readonly sweep: (dryRun: boolean) => Promise<void>;
}

export type JanitorStore = StoreApi<JanitorState>;

async function readStatus(): Promise<Pick<JanitorState, "status" | "degraded">> {
  const status = await fetchArtifactCacheStatus();
  if (status === null) return { status: "Artifact cache status unavailable.", degraded: false };
  if (!status.configured) {
    return {
      status: "Artifact cache relay is not configured on this instance.",
      degraded: false,
    };
  }
  const parts = [
    `Status: ${status.status}`,
    `Spool: ${computeSpoolUsage(status).valueText}`,
    `R2: ${computeR2Budget(status).valueText}`,
  ];
  if (status.error !== null) parts.push(status.error);
  return { status: parts.join(" · "), degraded: status.status !== "online" };
}

export function createJanitorStore(): JanitorStore {
  return createStore<JanitorState>()((set, get) => ({
    status: "Loading artifact cache status…",
    degraded: false,
    sweeping: false,
    confirming: false,
    errors: [],
    result: "",
    loadStatus: async (): Promise<void> => {
      try {
        set(await readStatus());
      } catch (error) {
        set({ status: errorMessage(error) });
      }
    },
    setConfirming: (confirming): void => {
      set({ confirming });
    },
    sweep: async (dryRun): Promise<void> => {
      set({
        sweeping: true,
        confirming: false,
        errors: [],
        result: dryRun ? "Running dry-run sweep…" : "Running live janitor sweep…",
      });
      try {
        const raw = await operatorApi("artifacts/janitor", v.unknown(), { dry_run: dryRun });
        const result = parseJanitorSweepResult(raw);
        if (result === null) throw new Error("Unexpected janitor sweep response.");
        set({ result });
        await get().loadStatus();
      } catch (error) {
        set({ result: "", errors: errorLines(error) });
      } finally {
        set({ sweeping: false });
      }
    },
  }));
}

function SweepResult({ result }: { readonly result: JanitorSweepResult }): ReactElement {
  const counts = [
    ["r2_objects_scanned", String(result.r2ObjectsScanned)],
    ["r2_expired_deleted", String(result.r2ExpiredDeleted)],
    ["r2_budget_evicted", String(result.r2BudgetEvicted)],
    ["spools_unlinked", String(result.spoolsUnlinked)],
    ["warnings", result.warnings.length > 0 ? result.warnings.join("; ") : "None"],
  ] as const;
  return (
    <>
      <P>
        {result.dryRun
          ? "Dry-run sweep completed (no objects deleted)."
          : "Live janitor sweep completed."}
      </P>
      <dl className="my-3 grid grid-cols-[repeat(auto-fit,minmax(11rem,1fr))] gap-x-4 gap-y-2">
        {counts.map(([label, value]) => (
          <div key={label}>
            <dt className="text-[0.85rem] text-slate-muted">{label}</dt>
            <dd className="mt-[0.15rem] font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

const CONFIRMATION =
  "Confirm live janitor sweep: expired and over-budget R2 objects will be deleted and stale spools unlinked.";

export function JanitorSection({ store }: { readonly store: JanitorStore }): ReactElement {
  const state = useStore(store);
  const run = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  // The confirmation is in the page, hidden, so it has to be shown before focus can move to it.
  const setConfirming = (confirming: boolean): void => {
    flushSync(() => {
      state.setConfirming(confirming);
    });
    (confirming ? confirm : run).current?.focus();
  };
  return (
    <Section
      aria-labelledby="artifact-janitor-heading"
      className="rounded-md border border-slate-border bg-slate-surface px-5 py-4"
    >
      <H2 id="artifact-janitor-heading">Artifact Cache Janitor</H2>
      <P
        id="artifact-cache-state"
        role="status"
        className={state.degraded ? "text-slate-warn-soft" : undefined}
      >
        {state.status}
      </P>
      <div className="flex flex-wrap gap-3">
        <Button
          id="janitor-dry-run"
          disabled={state.sweeping}
          onClick={() => {
            void state.sweep(true);
          }}
        >
          Dry-Run Sweep
        </Button>
        <Button
          ref={run}
          id="janitor-run"
          disabled={state.sweeping}
          onClick={() => {
            setConfirming(true);
          }}
        >
          Run Sweep
        </Button>
      </div>
      <div
        id="janitor-confirm-box"
        className="my-3 rounded border border-slate-warn-soft p-3"
        hidden={!state.confirming}
      >
        <P>{CONFIRMATION}</P>
        <div className="flex flex-wrap gap-3">
          <Button
            ref={confirm}
            id="janitor-confirm-run"
            disabled={state.sweeping}
            onClick={() => {
              void state.sweep(false);
            }}
          >
            Confirm live sweep
          </Button>
          <Button
            id="janitor-confirm-cancel"
            onClick={() => {
              setConfirming(false);
            }}
          >
            Cancel
          </Button>
        </div>
      </div>
      <ErrorList id="janitor-errors" errors={state.errors} />
      <div id="janitor-result" role="status">
        {typeof state.result === "string" ? state.result : <SweepResult result={state.result} />}
      </div>
    </Section>
  );
}
