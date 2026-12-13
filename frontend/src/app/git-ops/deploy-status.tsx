// The host's deploy and drain status as the dispatcher reports it (gh-runner#743):
// which deploy, which phase, target vs running closure, blocker, drain and lock.
// The server's verdict is shown first so a stale `done` or a pre-check lock
// cannot be read as a deploy in progress or a success.
import type { ReactElement } from "react";
import * as v from "valibot";

import { formatDateTime, fromUnixSeconds } from "../../time";
import { alertClass } from "../hosts/telemetry-ui";

const STALE_CONTROLLER_S = 600;

const DrainSchema = v.object({
  present: v.boolean(),
  owner: v.optional(v.nullable(v.string()), null),
  rollout_id: v.optional(v.nullable(v.string()), null),
  expires_at: v.optional(v.nullable(v.number()), null),
  seconds_left: v.optional(v.nullable(v.number()), null),
  expired: v.optional(v.nullable(v.boolean()), null),
});

const LockSchema = v.object({
  state: v.string(),
  autonomous: v.boolean(),
  started: v.optional(v.nullable(v.number()), null),
  rollout_id: v.optional(v.nullable(v.string()), null),
});

export const DeployStatusSchema = v.object({
  observed_at: v.number(),
  active_jobs: v.number(),
  drain: DrainSchema,
  phase: v.optional(v.nullable(v.string()), null),
  deploy_id: v.optional(v.nullable(v.string()), null),
  intent_present: v.optional(v.nullable(v.boolean()), null),
  status_updated_at: v.optional(v.nullable(v.number()), null),
  started_at: v.optional(v.nullable(v.number()), null),
  deadline: v.optional(v.nullable(v.number()), null),
  blocked_by: v.optional(v.nullable(v.string()), null),
  reason: v.optional(v.nullable(v.string()), null),
  target_system: v.optional(v.nullable(v.string()), null),
  current_system: v.optional(v.nullable(v.string()), null),
  converged: v.optional(v.nullable(v.boolean()), null),
  lock: v.optional(v.nullable(LockSchema), null),
});

export const DeployVerdictSchema = v.object({ kind: v.string(), summary: v.string() });

export type DeployStatus = v.InferOutput<typeof DeployStatusSchema>;
export type DeployVerdict = v.InferOutput<typeof DeployVerdictSchema>;

export function parseDeployStatus(value: unknown): DeployStatus | undefined {
  const parsed = v.safeParse(DeployStatusSchema, value);
  return parsed.success ? parsed.output : undefined;
}

export function parseDeployVerdict(value: unknown): DeployVerdict | undefined {
  const parsed = v.safeParse(DeployVerdictSchema, value);
  return parsed.success ? parsed.output : undefined;
}

/** `/nix/store/<hash>-nixos-system-<name>` shortened to its first 8 hash characters. */
export function shortClosure(path: string | null): string {
  if (path === null) return "unknown";
  const base = path.slice(path.lastIndexOf("/") + 1);
  return base.slice(0, 8);
}

export function convergedLabel(status: DeployStatus): string {
  if (status.converged === true) return "yes";
  if (status.converged === false) return "NO";
  return "unknown";
}

export function drainLabel(drain: DeployStatus["drain"]): string {
  if (!drain.present) return "none";
  const owner = drain.owner ?? "unknown owner";
  if (drain.expired === true) return `${owner}, expired`;
  if (drain.seconds_left === null) return `${owner}, no deadline`;
  return `${owner}, ${String(Math.round(drain.seconds_left / 60))} min left`;
}

function at(seconds: number | null): string {
  return seconds === null ? "none" : formatDateTime(fromUnixSeconds(seconds));
}

export function staleControllerAgeMinutes(status: DeployStatus): number | null {
  if (status.status_updated_at === null) return null;
  const age = status.observed_at - status.status_updated_at;
  return age > STALE_CONTROLLER_S ? Math.floor(age / 60) : null;
}

/** gh-runner#1313: the badge of a rollout that holds the host, "Draining · 1 job · 74 min", or null. */
export function rolloutBadge(status: DeployStatus): string | null {
  const phase = status.phase;
  if (phase !== "draining" && phase !== "verifying") return null;
  const minutes =
    status.started_at === null
      ? null
      : Math.max(0, Math.floor((status.observed_at - status.started_at) / 60));
  const elapsed = minutes === null ? [] : [`${String(minutes)} min`];
  if (phase === "verifying") return ["Post-switch checks", ...elapsed].join(" · ");
  const jobs = (status.blocked_by ?? "")
    .split(",")
    .map((job) => job.trim())
    .filter((job) => job !== "");
  const waiting =
    jobs.length === 0 ? [] : [`${String(jobs.length)} job${jobs.length === 1 ? "" : "s"}`];
  return ["Draining", ...waiting, ...elapsed].join(" · ");
}

export function DeployStatusLines({
  status,
  verdict,
  queued,
}: {
  readonly status: DeployStatus;
  readonly verdict: DeployVerdict | undefined;
  readonly queued: number | null;
}): ReactElement {
  const lock = status.lock;
  const staleMinutes = staleControllerAgeMinutes(status);
  const isDrainBacklog = status.drain.present && queued !== null && queued > 0;
  const queuedText =
    queued === null
      ? "unknown queued"
      : isDrainBacklog
        ? `${String(queued)} queued (drain backlog)`
        : `${String(queued)} queued`;
  return (
    <div data-testid="deploy-status">
      {rolloutBadge(status) !== null && (
        <div
          className={alertClass("warn", "mb-1 inline-block px-1.5 py-0.5 text-[11.5px]")}
          data-testid="deploy-rollout-badge"
        >
          {rolloutBadge(status)}
        </div>
      )}
      {verdict !== undefined && <div data-verdict={verdict.kind}>{verdict.summary}</div>}
      {staleMinutes !== null && (
        <div
          className={alertClass("warn", "mt-1 inline-block px-1.5 py-0.5 text-[11.5px]")}
          data-testid="deploy-controller-stale"
        >
          {`▲ Controller stale (${String(staleMinutes)}m)`}
        </div>
      )}
      <div>{`Deploy · ${status.deploy_id ?? "none"} · ${status.phase ?? "unknown"}`}</div>
      <div>
        {`Target ${shortClosure(status.target_system)} · running ${shortClosure(status.current_system)} · converged ${convergedLabel(status)}`}
      </div>
      {status.blocked_by !== null && (
        <div>{`Blocked by · ${status.blocked_by} · deadline ${at(status.deadline)}`}</div>
      )}
      <div>{`Drain file · ${drainLabel(status.drain)}`}</div>
      {lock !== null && (
        <div>
          {`Lock · ${lock.state}${lock.autonomous ? " (controller)" : ""} · intent ${status.intent_present === true ? "armed" : "absent"}`}
        </div>
      )}
      <div data-drain-backlog={isDrainBacklog ? "true" : undefined}>
        {`Jobs · ${String(status.active_jobs)} active · ${queuedText}`}
      </div>
    </div>
  );
}
