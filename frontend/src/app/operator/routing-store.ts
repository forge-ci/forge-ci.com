// Routing commands: the audit of commands Signal recorded, the overrides among them that
// are still active, and the form that records a new command.
import * as v from "valibot";
import { createStore, type StoreApi } from "zustand/vanilla";

import { SingleFlightTask } from "../../async-runtime";
import { AuditPageSchema, type AuditEntry } from "../../operator-schemas";
import { parseLocalDateTimeInput } from "../../time";
import { errorLines, errorMessage, operatorApi } from "./api";

export interface CommandForm {
  readonly kind: AuditEntry["kind"];
  /** "true" enables an override, "false" ends one. */
  readonly enabled: "true" | "false";
  readonly repo: string;
  readonly lane: string;
  readonly reason: string;
  /** Value of the `datetime-local` input. */
  readonly expiry: string;
}

const EMPTY_FORM: CommandForm = {
  kind: "drain",
  enabled: "true",
  repo: "",
  lane: "",
  reason: "",
  expiry: "",
};

export interface RoutingState {
  /** Newest first; grows when earlier pages are loaded. */
  readonly commands: readonly AuditEntry[];
  /** Cursor of the next earlier page; `null` when there is none. */
  readonly cursor: number | null;
  readonly loading: boolean;
  /** Whether the audit could be read: it decides what the overrides section says. */
  readonly overrides: "loading" | "ready" | "unavailable";
  /** Why the audit could not be read, or that it is empty. */
  readonly auditMessage: string;
  /** The time overrides are compared with; `tick()` moves it on. */
  readonly now: number;
  readonly form: CommandForm;
  readonly recording: boolean;
  readonly formErrors: readonly string[];
  readonly formResult: string;
  /** Load the newest page, or the page before `before` and add it to the list. */
  readonly loadAudit: (before?: number) => Promise<void>;
  readonly tick: () => void;
  readonly setField: (field: Partial<CommandForm>) => void;
  /** Fill the form in to end `entry`'s override; the reason and expiry are left to the operator. */
  readonly prepareEnd: (entry: AuditEntry) => void;
  readonly record: () => Promise<void>;
  readonly dispose: () => void;
}

export type RoutingStore = StoreApi<RoutingState>;

export function overrideTarget(entry: AuditEntry): string {
  return entry.kind === "drain"
    ? "Fleet drain"
    : ["Force hosted", entry.repo, entry.lane].filter(Boolean).join(" · ");
}

export function isActiveOverride(entry: AuditEntry, now: number): boolean {
  return entry.active && entry.expires_ms > now;
}

export function timeRemaining(entry: AuditEntry, now: number): string {
  const minutes = Math.ceil((entry.expires_ms - now) / 60_000);
  return minutes <= 1 ? "less than a minute left" : `${String(minutes)} min left`;
}

type Set = RoutingStore["setState"];
type Get = RoutingStore["getState"];

async function loadPage(
  set: Set,
  get: Get,
  before: number | undefined,
  signal: AbortSignal,
): Promise<void> {
  set({ loading: true });
  try {
    const query = before === undefined ? "" : `?before=${String(before)}`;
    const page = await operatorApi(`toggles${query}`, AuditPageSchema, undefined, signal);
    if (signal.aborted) return;
    const commands = before === undefined ? page.entries : [...get().commands, ...page.entries];
    set({
      commands,
      cursor: page.next_before,
      overrides: "ready",
      auditMessage: commands.length > 0 ? "" : "No routing commands recorded.",
      now: Date.now(),
    });
  } catch (error) {
    if (signal.aborted) return;
    // Overrides already on screen stay; they are still the latest known state.
    const known = get().commands.length > 0;
    set({
      auditMessage: errorMessage(error),
      overrides: known ? get().overrides : "unavailable",
    });
  } finally {
    if (!signal.aborted) set({ loading: false });
  }
}

async function recordCommand(set: Set, get: Get): Promise<void> {
  const { form } = get();
  set({ formErrors: [], formResult: "" });
  const expires = parseLocalDateTimeInput(form.expiry);
  if (form.reason.trim() === "" || expires === null || expires <= Date.now()) {
    set({ formErrors: ["Enter a reason and a future expiry."] });
    return;
  }
  set({ recording: true });
  try {
    const scoped = form.kind !== "drain";
    await operatorApi("toggles", v.unknown(), {
      kind: form.kind,
      enabled: form.enabled === "true",
      repo: scoped ? form.repo.trim() : "",
      lane: scoped ? form.lane.trim() : "",
      reason: form.reason.trim(),
      expires_ms: expires,
    });
    set({ form: EMPTY_FORM, formResult: "Signal recorded the routing command." });
    await get().loadAudit();
  } catch (error) {
    set({ formErrors: errorLines(error) });
  } finally {
    set({ recording: false });
  }
}

export function createRoutingStore(): RoutingStore {
  const auditTask = new SingleFlightTask();
  return createStore<RoutingState>()((set, get) => ({
    commands: [],
    cursor: null,
    loading: true,
    overrides: "loading",
    auditMessage: "",
    now: Date.now(),
    form: EMPTY_FORM,
    recording: false,
    formErrors: [],
    formResult: "",
    loadAudit: async (before): Promise<void> => {
      await auditTask.run((signal) => loadPage(set, get, before, signal), "abort-previous");
    },
    tick: (): void => {
      if (get().commands.length > 0) set({ now: Date.now() });
    },
    setField: (field): void => {
      set({ form: { ...get().form, ...field } });
    },
    prepareEnd: (entry): void => {
      set({
        form: {
          kind: entry.kind,
          enabled: "false",
          repo: entry.repo,
          lane: entry.lane,
          reason: "",
          expiry: "",
        },
      });
    },
    record: (): Promise<void> => recordCommand(set, get),
    dispose: (): void => {
      auditTask.dispose();
    },
  }));
}
