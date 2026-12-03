import * as v from "valibot";

export const FieldErrorSchema = v.object({
  loc: v.array(v.union([v.string(), v.number()])),
  msg: v.string(),
});

export const ErrorBodySchema = v.object({
  detail: v.optional(v.union([v.string(), v.array(FieldErrorSchema)])),
});

export const PolicySchema = v.object({
  base: v.string(),
  source: v.string(),
  expected_hash: v.string(),
  signal_hash: v.nullable(v.string()),
});

export const PolicyEditResultSchema = v.object({
  diff: v.string(),
  url: v.optional(v.string()),
});

export const AuditEntrySchema = v.object({
  id: v.number(),
  kind: v.picklist(["drain", "force_hosted"]),
  repo: v.string(),
  lane: v.string(),
  enabled: v.boolean(),
  actor: v.string(),
  reason: v.string(),
  created_ms: v.number(),
  expires_ms: v.number(),
  active: v.boolean(),
});

export const AuditPageSchema = v.object({
  entries: v.array(AuditEntrySchema),
  next_before: v.nullable(v.number()),
});

export type FieldError = v.InferOutput<typeof FieldErrorSchema>;
export type AuditEntry = v.InferOutput<typeof AuditEntrySchema>;
