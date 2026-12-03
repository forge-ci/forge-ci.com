import * as v from "valibot";

import { fetchWithTimeout } from "./async-runtime";

export class ApiValidationError extends Error {
  readonly label: string;

  constructor(label: string, detail: string) {
    super(`Invalid ${label} response: ${detail}`);
    this.name = "ApiValidationError";
    this.label = label;
  }
}

export function validateJsonValue<T>(
  value: unknown,
  schema: v.GenericSchema<unknown, T>,
  label: string,
): T {
  const result = v.safeParse(schema, value);
  if (!result.success) {
    const first = result.issues[0];
    const path = first.path?.map((item) => String(item.key)).join(".") ?? "";
    const msg = first.message;
    throw new ApiValidationError(label, path === "" ? msg : `${path}: ${msg}`);
  }
  return result.output;
}

export function parseValidatedJson<T>(
  text: string,
  schema: v.GenericSchema<unknown, T>,
  label: string,
): T {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "malformed JSON";
    throw new ApiValidationError(label, detail);
  }
  return validateJsonValue(raw, schema, label);
}

export async function readResponseJsonValidated<T>(
  response: Response,
  schema: v.GenericSchema<unknown, T>,
  label: string,
): Promise<T> {
  const raw: unknown = await response.json();
  return validateJsonValue(raw, schema, label);
}

export async function readResponseJsonUnknown(response: Response): Promise<unknown> {
  return (await response.json()) as unknown;
}

export async function fetchValidatedJson<T>(
  url: string,
  schema: v.GenericSchema<unknown, T>,
  init?: RequestInit,
  label = url,
): Promise<T> {
  const response = await fetchWithTimeout(url, init);
  if (!response.ok) {
    throw new Error(`${label}: HTTP ${String(response.status)}`);
  }
  return readResponseJsonValidated(response, schema, label);
}

const ErrorDetailSchema = v.object({
  detail: v.optional(v.unknown()),
});

export async function readErrorDetail(response: Response): Promise<string | null> {
  try {
    const raw: unknown = await response.json();
    const parsed = v.safeParse(ErrorDetailSchema, raw);
    if (
      parsed.success &&
      typeof parsed.output.detail === "string" &&
      parsed.output.detail.trim() !== ""
    ) {
      return parsed.output.detail.trim();
    }
  } catch {
    // Non-JSON error response.
  }
  return null;
}
