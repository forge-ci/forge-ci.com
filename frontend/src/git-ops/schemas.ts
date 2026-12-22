import * as v from "valibot";

import type { components } from "../generated/api-types";

type Schemas = components["schemas"];

const PoolHostHoldSchema = v.object({
  reason: v.string(),
  age_s: v.optional(v.number(), 0),
});

export const PoolHostSchema = v.object({
  host: v.string(),
  lane: v.string(),
  age_s: v.number(),
  busy: v.number(),
  starting: v.optional(v.number(), 0),
  max: v.number(),
  queued: v.number(),
  hold: v.optional(v.nullable(PoolHostHoldSchema), null),
});

const JobEtaSchema = v.object({
  basis: v.picklist(["step_profile", "job_survival", "queue_plus_job"]),
  confidence: v.picklist(["high", "medium", "low", "unavailable"]),
  remaining_p50_s: v.nullable(v.number()),
  remaining_p95_s: v.nullable(v.number()),
  finish_at_p50: v.nullable(v.number()),
  finish_at_p95: v.nullable(v.number()),
  overdue_s: v.optional(v.nullable(v.number()), null),
  queue_wait_p50_s: v.optional(v.nullable(v.number()), null),
  matched_steps: v.optional(v.number(), 0),
  total_remaining_steps: v.optional(v.number(), 0),
  samples: v.optional(v.number(), 0),
});

const StepTupleSchema = v.tuple([v.string(), v.string(), v.nullable(v.string())]);

export const LiveJobSchema = v.object({
  id: v.number(),
  run_id: v.number(),
  attempt: v.optional(v.number(), 1),
  repo: v.string(),
  workflow: v.nullable(v.string()),
  workflow_id: v.optional(v.nullable(v.number()), null),
  title: v.optional(v.string(), ""),
  name: v.string(),
  branch: v.nullable(v.string()),
  status: v.optional(v.string(), ""),
  conclusion: v.nullable(v.string()),
  runner_name: v.optional(v.nullable(v.string()), null),
  runner_group_name: v.optional(v.nullable(v.string()), null),
  runner: v.nullable(v.string()),
  placement: v.optional(
    v.picklist(["Dell", "GitHub hosted", "Other runner", "Unassigned"]),
    "Unassigned",
  ),
  html_url: v.optional(v.nullable(v.string()), null),
  head_sha: v.optional(v.nullable(v.string()), null),
  actor: v.optional(v.nullable(v.string()), null),
  pr_number: v.optional(v.nullable(v.number()), null),
  event: v.optional(v.nullable(v.string()), null),
  labels: v.optional(v.array(v.string()), []),
  created_at: v.optional(v.number(), 0),
  started_at: v.optional(v.nullable(v.number()), null),
  ref: v.picklist(["main", "merge_group", "pr", "branch"]),
  state: v.picklist(["queued", "running", "finished"]),
  host: v.string(),
  slot: v.optional(v.nullable(v.string()), null),
  stale: v.boolean(),
  completed_at: v.nullable(v.number()),
  waited_s: v.nullable(v.number()),
  runtime_s: v.nullable(v.number()),
  typical_s: v.nullable(v.number()),
  p95_s: v.optional(v.nullable(v.number()), null),
  baseline_samples: v.optional(v.number(), 0),
  eta: v.optional(v.nullable(JobEtaSchema), null),
  steps: v.array(StepTupleSchema),
});

export const JobsSummarySchema = v.object({
  running: v.optional(v.number(), 0),
  dell: v.optional(v.number(), 0),
  hosted: v.optional(v.number(), 0),
  other: v.optional(v.number(), 0),
  queued: v.optional(v.number(), 0),
  stale_running: v.optional(v.number(), 0),
  stale_queued: v.optional(v.number(), 0),
  over_typical: v.optional(v.number(), 0),
  failed: v.optional(v.number(), 0),
  finished: v.optional(v.number(), 0),
  oldest_wait_s: v.optional(v.nullable(v.number()), null),
  wait_p50_s: v.optional(v.nullable(v.number()), null),
  wait_p95_s: v.optional(v.nullable(v.number()), null),
  runtime_p50_s: v.optional(v.nullable(v.number()), null),
  runtime_p95_s: v.optional(v.nullable(v.number()), null),
});

const JobCompletionSchema = v.object({
  id: v.number(),
  repo: v.string(),
  conclusion: v.string(),
});

export const JobsFeedSchema = v.object({
  now: v.number(),
  observed_at: v.nullable(v.number()),
  repositories: v.array(v.string()),
  limited_repositories: v.array(v.string()),
  host_options: v.array(v.string()),
  hosts: v.nullable(v.array(PoolHostSchema)),
  summary: JobsSummarySchema,
  filtered_summary: v.optional(v.nullable(JobsSummarySchema), null),
  jobs: v.array(LiveJobSchema),
  completions: v.optional(v.array(JobCompletionSchema), []),
});

export type JobsFeed = v.InferOutput<typeof JobsFeedSchema>;
export type LiveJob = v.InferOutput<typeof LiveJobSchema>;
export type JobsSummary = v.InferOutput<typeof JobsSummarySchema>;
export type PoolHost = v.InferOutput<typeof PoolHostSchema>;

// Compile-time OpenAPI contract lock: fails `tsc --noEmit` if backend schemas drift.
type AssertAssignable<T extends U, U> = T;
export type _JobsFeedContractCheck = AssertAssignable<JobsFeed, Schemas["JobsFeed"]>;
export type _LiveJobContractCheck = AssertAssignable<LiveJob, Schemas["LiveJob"]>;
export type _JobsSummaryContractCheck = AssertAssignable<JobsSummary, Schemas["JobsSummary"]>;
export type _PoolHostContractCheck = AssertAssignable<PoolHost, Schemas["PoolHost"]>;
export type _EtaConfidenceContractCheck = AssertAssignable<
  Schemas["EtaConfidence"],
  v.InferOutput<typeof JobEtaSchema>["confidence"]
>;
export type _EtaBasisContractCheck = AssertAssignable<
  Schemas["EtaBasis"],
  v.InferOutput<typeof JobEtaSchema>["basis"]
>;

const DrainIntentSchema = v.object({
  owner: v.optional(v.nullable(v.string()), null),
  reason: v.optional(v.nullable(v.string()), null),
  rollout_id: v.optional(v.nullable(v.string()), null),
  expires_at: v.optional(v.nullable(v.number()), null),
});

const DeployMarkerSchema = v.object({
  owner: v.optional(v.nullable(v.string()), null),
  step: v.optional(v.nullable(v.string()), null),
  ref: v.optional(v.nullable(v.string()), null),
});

const StaticLaneStatusSchema = v.object({
  lane: v.string(),
  org: v.optional(v.nullable(v.string()), null),
  count: v.optional(v.nullable(v.number()), null),
  online: v.optional(v.nullable(v.number()), null),
  busy: v.optional(v.nullable(v.number()), null),
  idle: v.optional(v.nullable(v.number()), null),
  status: v.optional(
    v.picklist(["standing", "unprovisioned", "ready_for_dynamic_jit", "exemption_stale"]),
    "standing",
  ),
  blocker: v.optional(v.nullable(v.string()), null),
  reason: v.optional(v.string(), ""),
  preferred_path: v.optional(v.nullable(v.string()), null),
  install_url: v.optional(v.nullable(v.string()), null),
  discovered_installation_id: v.optional(v.nullable(v.number()), null),
});

export const FleetHostSchema = v.object({
  host: v.string(),
  state: v.picklist(["serving", "draining", "deploying", "offline", "scheduled_off", "unknown"]),
  drain: v.nullable(DrainIntentSchema),
  deploy: v.nullable(DeployMarkerSchema),
  busy: v.nullable(v.number()),
  capacity: v.nullable(v.number()),
  queued: v.nullable(v.number()),
  lanes: v.optional(v.array(PoolHostSchema), []),
  static_lanes: v.optional(v.array(StaticLaneStatusSchema), []),
  deploy_mode: v.optional(v.unknown()),
  deploy_status: v.optional(v.unknown()),
  deploy_verdict: v.optional(v.unknown()),
  disk_janitor: v.optional(v.unknown()),
  dispatcher_telemetry: v.optional(v.unknown()),
  operating_hours: v.optional(v.unknown()),
  health_red_reasons: v.optional(v.array(v.string()), []),
});

const FleetConfigDriftSchema = v.object({
  revisions: v.optional(v.record(v.string(), v.string()), {}),
  policy_hashes: v.optional(v.record(v.string(), v.string()), {}),
  knob_hashes: v.optional(v.record(v.string(), v.string()), {}),
  revision_drift: v.optional(v.boolean(), false),
  policy_hash_drift: v.optional(v.boolean(), false),
  knob_hash_drift: v.optional(v.boolean(), false),
});

export const FleetPolicySchema = v.object({
  hosts: v.array(FleetHostSchema),
  signal_policy_hash: v.nullable(v.string()),
  config_drift: v.optional(v.nullable(FleetConfigDriftSchema), null),
  always_drain_before_update: v.boolean(),
  update_deadline_minutes: v.number(),
  max_request_deadline_minutes: v.number(),
});

export const ActionReceiptSchema = v.object({
  id: v.string(),
  expires_at: v.nullable(v.number()),
  action: v.optional(v.picklist(["drain", "undrain"])),
  actor: v.optional(v.string()),
  host: v.optional(v.string()),
  reason: v.optional(v.string()),
  requested_at: v.optional(v.number()),
  status: v.optional(v.literal("requested")),
});

export type FleetHostPayload = v.InferOutput<typeof FleetHostSchema>;
export type FleetPolicyPayload = v.InferOutput<typeof FleetPolicySchema>;
export type ActionReceiptPayload = v.InferOutput<typeof ActionReceiptSchema>;

export type _FleetPolicyContractCheck = AssertAssignable<
  Omit<FleetPolicyPayload, "hosts">,
  Omit<Schemas["FleetPolicy"], "hosts">
>;

const ActionsJobSchema = v.object({
  id: v.number(),
  run_id: v.number(),
  attempt: v.number(),
  workflow: v.nullable(v.string()),
  title: v.string(),
  branch: v.nullable(v.string()),
  name: v.string(),
  status: v.string(),
  conclusion: v.nullable(v.string()),
  runner: v.nullable(v.string()),
  placement: v.picklist(["Dell", "GitHub hosted", "Other runner", "Unassigned"]),
  created_at: v.number(),
  started_at: v.nullable(v.number()),
  completed_at: v.nullable(v.number()),
  steps: v.array(StepTupleSchema),
});

const ActionsRepositorySchema = v.object({
  name: v.string(),
  observed_at: v.nullable(v.number()),
  partial: v.boolean(),
  jobs: v.array(ActionsJobSchema),
});

const ActionsSnapshotSchema = v.object({
  observed_at: v.number(),
  repositories: v.array(ActionsRepositorySchema),
});

const HostedRunnerEventSchema = v.object({
  id: v.optional(v.string(), ""),
  host: v.string(),
  repo: v.optional(v.nullable(v.string()), null),
  runner: v.string(),
  job: v.string(),
  phase: v.picklist(["started", "finished"]),
  result: v.nullable(v.string()),
  observed_at: v.number(),
});

export const GitOpsFeedSchema = v.object({
  now: v.optional(v.nullable(v.number()), null),
  actions: v.nullable(ActionsSnapshotSchema),
  runner_events: v.array(HostedRunnerEventSchema),
});

export type GitOpsHistoryFeed = v.InferOutput<typeof GitOpsFeedSchema>;
export type GitOpsHistoryJob = v.InferOutput<typeof ActionsJobSchema>;
export type GitOpsHistoryRepo = v.InferOutput<typeof ActionsRepositorySchema>;
export type GitOpsRunnerEvent = v.InferOutput<typeof HostedRunnerEventSchema>;

export type _GitOpsFeedContractCheck = AssertAssignable<GitOpsHistoryFeed, Schemas["GitOpsFeed"]>;
