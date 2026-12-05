// Requests to `/api/operator/*` and the errors they can fail with.
import * as v from "valibot";

import { readResponseJsonUnknown, validateJsonValue } from "../../api-validate";
import { fetchWithTimeout } from "../../async-runtime";
import { ErrorBodySchema, type FieldError } from "../../operator-schemas";

/** The server rejected individual fields of a request. */
export class ValidationError extends Error {
  readonly fields: FieldError[];

  constructor(fields: FieldError[]) {
    super("Check the highlighted fields.");
    this.fields = fields;
  }
}

/** GET `path`, or POST `body` to it, and validate the answer against `schema`. */
export async function operatorApi<T>(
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

export function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  return error instanceof Error ? error.message : "The request could not be completed.";
}

/** One line per rejected field, or the error's message. */
export function errorLines(error: unknown): string[] {
  if (!(error instanceof ValidationError)) return [errorMessage(error)];
  return error.fields.map(({ loc, msg }) => `${loc.slice(1).join(".") || "Policy"} — ${msg}`);
}
