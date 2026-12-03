import { ESLint } from "eslint";
import * as v from "valibot";
import { describe, expect, it } from "vitest";

import {
  ApiValidationError,
  parseValidatedJson,
  readResponseJsonValidated,
  validateJsonValue,
} from "./api-validate";
import { JobsFeedSchema } from "./git-ops/schemas";

describe("api-validate runtime schema boundary", () => {
  const SampleSchema = v.object({
    id: v.number(),
    name: v.string(),
  });

  it("validates well-formed JSON payloads and rejects malformed shapes", async () => {
    expect(validateJsonValue({ id: 42, name: "ok" }, SampleSchema, "sample")).toEqual({
      id: 42,
      name: "ok",
    });
    expect(() => validateJsonValue({ id: "bad", name: "ok" }, SampleSchema, "sample")).toThrow(
      ApiValidationError,
    );

    expect(parseValidatedJson('{"id":7,"name":"x"}', SampleSchema, "sample")).toEqual({
      id: 7,
      name: "x",
    });
    expect(() => parseValidatedJson("{broken", SampleSchema, "sample")).toThrow(ApiValidationError);

    const response = Response.json({ id: 9, name: "resp" });
    await expect(readResponseJsonValidated(response, SampleSchema, "sample")).resolves.toEqual({
      id: 9,
      name: "resp",
    });
  });

  it("validates a JobsFeed payload against the OpenAPI-locked schema", () => {
    const parsed = validateJsonValue(
      {
        now: 1_800_000_000,
        observed_at: 1_799_999_990,
        repositories: ["forge-ci/soldr"],
        limited_repositories: [],
        host_options: ["dell-fsx3mn2"],
        hosts: [],
        summary: {
          running: 0,
          dell: 0,
          hosted: 0,
          queued: 0,
          over_typical: 0,
          failed: 0,
          finished: 0,
          oldest_wait_s: null,
          wait_p50_s: null,
          wait_p95_s: null,
        },
        jobs: [],
      },
      JobsFeedSchema,
      "/api/git-ops/jobs",
    );
    expect(parsed.completions).toEqual([]);
    expect(parsed.filtered_summary).toBeNull();
  });
});

describe("ESLint enforcement: forge-api/no-unchecked-response-json", () => {
  const frontendRoot = new URL("..", import.meta.url).pathname;
  const nonBlessedFile = new URL("./git-ops.ts", import.meta.url).pathname;
  const blessedFile = new URL("./api-validate.ts", import.meta.url).pathname;
  const eslint = new ESLint({ cwd: frontendRoot });

  async function apiRuleErrors(code: string, filePath = nonBlessedFile): Promise<string[]> {
    const [result] = await eslint.lintText(code, { filePath });
    return (result?.messages ?? [])
      .filter((msg) => msg.ruleId === "forge-api/no-unchecked-response-json")
      .map((msg) => msg.message);
  }

  it("RED: rejects raw response.json() and JSON.parse() outside blessed boundary modules", async () => {
    const forbidden = [
      "export async function f(r: Response): Promise<unknown> { return await r.json(); }\n",
      "export function g(s: string): unknown { return JSON.parse(s); }\n",
    ];
    for (const snippet of forbidden) {
      const errors = await apiRuleErrors(snippet);
      expect(errors.length, `Expected lint error for: ${snippet}`).toBeGreaterThan(0);
      expect(errors[0]).toContain("src/api-validate.ts");
    }
  }, 15_000);

  it("GREEN: allows blessed src/api-validate.ts callers and internal boundary implementation", async () => {
    const callerErrors = await apiRuleErrors(
      'import * as v from "valibot";\nimport { fetchValidatedJson } from "./api-validate";\nexport function f(): Promise<string> { return fetchValidatedJson("/api/x", v.string()); }\n',
    );
    expect(callerErrors).toEqual([]);

    const internalErrors = await apiRuleErrors(
      "export async function f(r: Response): Promise<unknown> { return await r.json(); }\n",
      blessedFile,
    );
    expect(internalErrors).toEqual([]);
  }, 15_000);
});
