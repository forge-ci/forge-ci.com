import * as v from "valibot";

import "./run-views/style.css";
import "./operator.css";
import { readResponseJsonUnknown, validateJsonValue } from "./api-validate";
import { AsyncLoop, fetchWithTimeout, SingleFlightTask } from "./async-runtime";
import {
  computeR2Budget,
  computeSpoolUsage,
  fetchArtifactCacheStatus,
  parseJanitorSweepResult,
  type JanitorSweepResult,
} from "./artifacts";
import {
  AuditPageSchema,
  ErrorBodySchema,
  PolicyEditResultSchema,
  PolicySchema,
  type AuditEntry,
  type FieldError,
} from "./operator-schemas";
import { formatDateTime, parseLocalDateTimeInput } from "./time";

// The template defines the element type for each fixed ID.
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
function control<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing #${id}`);
  return node as T;
}

async function api<T>(
  path: string,
  schema: v.GenericSchema<unknown, T>,
  body?: object,
  signal?: AbortSignal,
): Promise<T> {
  const init: RequestInit = {
    ...(body
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
    ...(signal === undefined ? {} : { signal }),
  };
  const response = await fetchWithTimeout(`/api/operator/${path}`, init);
  const result = await readResponseJsonUnknown(response);
  if (response.ok) return validateJsonValue(result, schema, `/api/operator/${path}`);
  const parsedError = v.safeParse(ErrorBodySchema, result);
  const detail = parsedError.success ? parsedError.output.detail : undefined;
  if (Array.isArray(detail)) throw new ValidationError(detail);
  throw new Error(detail ?? "The request could not be completed.");
}

function item(text: string): HTMLLIElement {
  const row = document.createElement("li");
  row.textContent = text;
  return row;
}

function message(error: unknown): string {
  if (typeof error === "string") return error;
  return error instanceof Error ? error.message : "The request could not be completed.";
}

class ValidationError extends Error {
  readonly fields: FieldError[];

  constructor(fields: FieldError[]) {
    super("Check the highlighted fields.");
    this.fields = fields;
  }
}

function showErrors(target: HTMLElement, error: unknown): void {
  if (!(error instanceof ValidationError)) {
    target.replaceChildren(item(message(error)));
    return;
  }
  const fields = error.fields;
  target.replaceChildren(
    ...fields.map(({ loc, msg }) => item(`${loc.slice(1).join(".") || "Policy"} — ${msg}`)),
  );
}

const policyForm = control<HTMLFormElement>("policy-form");
const source = control<HTMLTextAreaElement>("policy-source");
const policyState = control("policy-state");
const policyErrors = control("policy-errors");
const diff = control("policy-diff");
const preview = control<HTMLButtonElement>("preview-policy");
const publish = control<HTMLButtonElement>("publish-policy");
const policyResult = control("policy-result");
let base = "";

async function loadPolicy(): Promise<void> {
  const policy = await api("policy", PolicySchema);
  base = policy.base;
  source.value = policy.source;
  const running = policy.signal_hash;
  if (running !== null) {
    const drift = running !== policy.expected_hash;
    const state = document.createElement("strong");
    state.textContent = drift
      ? "Signal policy hash differs from GitHub"
      : "Signal policy matches GitHub";
    state.classList.toggle("drift", drift);
    policyState.replaceChildren(
      state,
      document.createTextNode(` · GitHub ${policy.expected_hash} · Signal ${running}`),
    );
  } else {
    policyState.textContent = `GitHub ${policy.expected_hash} · Signal policy hash unavailable`;
  }
  policyForm.hidden = false;
}

function clearPreview(): void {
  diff.hidden = true;
  publish.hidden = true;
  policyResult.replaceChildren();
  policyErrors.replaceChildren();
}

async function editPolicy(openPr: boolean): Promise<void> {
  preview.disabled = true;
  publish.disabled = true;
  source.readOnly = true;
  clearPreview();
  try {
    const result = await api("policy", PolicyEditResultSchema, {
      base,
      source: source.value,
      publish: openPr,
    });
    diff.textContent = result.diff;
    diff.hidden = false;
    publish.hidden = openPr;
    if (result.url !== undefined) {
      const link = document.createElement("a");
      link.href = result.url;
      link.textContent = "View draft pull request on GitHub";
      policyResult.append(link);
    }
  } catch (error) {
    showErrors(policyErrors, error);
  } finally {
    preview.disabled = false;
    publish.disabled = false;
    source.readOnly = false;
  }
}

source.addEventListener("input", clearPreview);
policyForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void editPolicy(false);
});
publish.addEventListener("click", () => void editPolicy(true));

const toggleForm = control<HTMLFormElement>("toggle-form");
const kind = control<HTMLSelectElement>("kind");
const scope = control<HTMLFieldSetElement>("routing-scope");
const enabled = control<HTMLSelectElement>("enabled");
const repo = control<HTMLInputElement>("repo");
const lane = control<HTMLInputElement>("lane");
const reason = control<HTMLInputElement>("reason");
const expiry = control<HTMLInputElement>("expires_ms");
const record = control<HTMLButtonElement>("record-toggle");
const toggleErrors = control("toggle-errors");
const toggleResult = control("toggle-result");
const auditState = control("audit-state");
const older = control<HTMLButtonElement>("older-audit");
const activeToggles = control("active-toggles");
const overrideState = control("override-state");
let commands: AuditEntry[] = [];
let cursor: number | null = null;

function updateScope(): void {
  scope.hidden = kind.value === "drain";
  scope.disabled = scope.hidden;
}
kind.addEventListener("change", updateScope);

function endOverride(entry: AuditEntry): void {
  kind.value = entry.kind;
  enabled.value = "false";
  repo.value = entry.repo;
  lane.value = entry.lane;
  reason.value = "";
  expiry.value = "";
  updateScope();
  reason.focus();
}

function target(entry: AuditEntry): string {
  return entry.kind === "drain"
    ? "Fleet drain"
    : ["Force hosted", entry.repo, entry.lane].filter(Boolean).join(" · ");
}

function isActive(entry: AuditEntry): boolean {
  return entry.active && entry.expires_ms > Date.now();
}

function remaining(entry: AuditEntry): string {
  const minutes = Math.ceil((entry.expires_ms - Date.now()) / 60_000);
  return minutes <= 1 ? "less than a minute left" : `${String(minutes)} min left`;
}

function renderOverrides(): void {
  const active = commands.filter(isActive);
  overrideState.textContent = active.length
    ? "Temporary routing drift"
    : "No active overrides in the loaded audit.";
  overrideState.classList.toggle("drift", active.length > 0);
  const existing = new Map(Array.from(activeToggles.children).map((node) => [node.id, node]));
  for (const entry of active) {
    const id = `override-${String(entry.id)}`;
    const previous = existing.get(id);
    if (previous?.firstChild) {
      previous.firstChild.textContent = `${target(entry)} · ${remaining(entry)}`;
      existing.delete(id);
      continue;
    }
    const row = item(`${target(entry)} · ${remaining(entry)}`);
    row.id = id;
    const end = document.createElement("button");
    end.type = "button";
    end.textContent = "End override";
    end.addEventListener("click", () => {
      endOverride(entry);
    });
    row.append(end);
    activeToggles.append(row);
  }
  for (const row of existing.values()) row.remove();
}

const auditTask = new SingleFlightTask();

async function loadAudit(before?: number): Promise<void> {
  await auditTask.run(async (signal) => {
    older.disabled = true;
    try {
      const query = before === undefined ? "" : `?before=${String(before)}`;
      const result = await api(`toggles${query}`, AuditPageSchema, undefined, signal);
      if (signal.aborted) return;
      commands = before === undefined ? result.entries : [...commands, ...result.entries];
      cursor = result.next_before;
      older.hidden = cursor === null;
      const audit = control("audit-entries");
      audit.replaceChildren(
        ...commands.map((entry) =>
          item(
            `${formatDateTime(entry.created_ms)} · ${entry.enabled ? "Enabled" : "Ended"} ${target(entry)} · ${entry.actor} · ${entry.reason} · Expires ${formatDateTime(entry.expires_ms)}`,
          ),
        ),
      );
      auditState.textContent = commands.length ? "" : "No routing commands recorded.";
      renderOverrides();
    } catch (error) {
      if (signal.aborted) return;
      auditState.textContent = message(error);
      overrideState.textContent = "Current routing overrides unavailable.";
    } finally {
      if (!signal.aborted) older.disabled = false;
    }
  }, "abort-previous");
}

async function setToggle(): Promise<void> {
  toggleErrors.replaceChildren();
  toggleResult.replaceChildren();
  const expires = parseLocalDateTimeInput(expiry.value);
  if (!reason.value.trim() || expires === null || expires <= Date.now()) {
    toggleErrors.append(item("Enter a reason and a future expiry."));
    return;
  }
  record.disabled = true;
  try {
    await api("toggles", v.unknown(), {
      kind: kind.value,
      enabled: enabled.value === "true",
      repo: scope.disabled ? "" : repo.value.trim(),
      lane: scope.disabled ? "" : lane.value.trim(),
      reason: reason.value.trim(),
      expires_ms: expires,
    });
    toggleForm.reset();
    updateScope();
    toggleResult.textContent = "Signal recorded the routing command.";
    await loadAudit();
  } catch (error) {
    showErrors(toggleErrors, error);
  } finally {
    record.disabled = false;
  }
}

toggleForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void setToggle();
});
older.addEventListener("click", () => {
  if (cursor !== null) void loadAudit(cursor);
});
void loadPolicy().catch((error: unknown) => {
  policyState.textContent = message(error);
});
void loadAudit();
const overridesLoop = new AsyncLoop({
  intervalMs: 1000,
  run: (): void => {
    if (commands.length) renderOverrides();
  },
});
window.addEventListener("pagehide", () => {
  overridesLoop.dispose();
  auditTask.dispose();
});

const artifactCacheState = control("artifact-cache-state");
const janitorDryRun = control<HTMLButtonElement>("janitor-dry-run");
const janitorRun = control<HTMLButtonElement>("janitor-run");
const janitorConfirmBox = control("janitor-confirm-box");
const janitorConfirmRun = control<HTMLButtonElement>("janitor-confirm-run");
const janitorConfirmCancel = control<HTMLButtonElement>("janitor-confirm-cancel");
const janitorErrors = control("janitor-errors");
const janitorResult = control("janitor-result");

async function loadArtifactCacheState(): Promise<void> {
  try {
    const status = await fetchArtifactCacheStatus();
    if (status === null) {
      artifactCacheState.textContent = "Artifact cache status unavailable.";
      return;
    }
    if (!status.configured) {
      artifactCacheState.textContent = "Artifact cache relay is not configured on this instance.";
      return;
    }
    const spool = computeSpoolUsage(status);
    const r2 = computeR2Budget(status);
    const summaryParts = [
      `Status: ${status.status}`,
      `Spool: ${spool.valueText}`,
      `R2: ${r2.valueText}`,
    ];
    if (status.error !== null) summaryParts.push(status.error);
    artifactCacheState.textContent = summaryParts.join(" · ");
    artifactCacheState.classList.toggle("drift", status.status !== "online");
  } catch (error) {
    artifactCacheState.textContent = message(error);
  }
}

function renderJanitorResult(result: JanitorSweepResult): void {
  const heading = document.createElement("p");
  heading.textContent = result.dryRun
    ? "Dry-run sweep completed (no objects deleted)."
    : "Live janitor sweep completed.";
  const counts = document.createElement("dl");
  counts.className = "janitor-counts";
  const entries: readonly (readonly [string, string])[] = [
    ["r2_objects_scanned", String(result.r2ObjectsScanned)],
    ["r2_expired_deleted", String(result.r2ExpiredDeleted)],
    ["r2_budget_evicted", String(result.r2BudgetEvicted)],
    ["spools_unlinked", String(result.spoolsUnlinked)],
    ["warnings", result.warnings.length > 0 ? result.warnings.join("; ") : "None"],
  ];
  for (const [label, value] of entries) {
    const group = document.createElement("div");
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value;
    group.append(dt, dd);
    counts.append(group);
  }
  janitorResult.replaceChildren(heading, counts);
}

async function runJanitorSweep(dryRun: boolean): Promise<void> {
  janitorDryRun.disabled = true;
  janitorRun.disabled = true;
  janitorConfirmRun.disabled = true;
  janitorConfirmBox.hidden = true;
  janitorErrors.replaceChildren();
  janitorResult.textContent = dryRun ? "Running dry-run sweep…" : "Running live janitor sweep…";
  try {
    const raw = await api("artifacts/janitor", v.unknown(), { dry_run: dryRun });
    const parsed = parseJanitorSweepResult(raw);
    if (parsed === null) throw new Error("Unexpected janitor sweep response.");
    renderJanitorResult(parsed);
    await loadArtifactCacheState();
  } catch (error) {
    janitorResult.replaceChildren();
    showErrors(janitorErrors, error);
  } finally {
    janitorDryRun.disabled = false;
    janitorRun.disabled = false;
    janitorConfirmRun.disabled = false;
  }
}

janitorDryRun.addEventListener("click", () => {
  janitorConfirmBox.hidden = true;
  void runJanitorSweep(true);
});
janitorRun.addEventListener("click", () => {
  janitorConfirmBox.hidden = false;
  janitorConfirmRun.focus();
});
janitorConfirmCancel.addEventListener("click", () => {
  janitorConfirmBox.hidden = true;
  janitorRun.focus();
});
janitorConfirmRun.addEventListener("click", () => {
  void runJanitorSweep(false);
});
void loadArtifactCacheState();
