import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

describe("ESLint enforcement: forge-runtime plugin", () => {
  const frontendRoot = new URL("..", import.meta.url).pathname;
  const nonBlessedFile = new URL("./git-ops.ts", import.meta.url).pathname;
  const eslint = new ESLint({ cwd: frontendRoot });

  async function runtimeRuleIds(code: string): Promise<string[]> {
    const [result] = await eslint.lintText(code, { filePath: nonBlessedFile });
    return (result?.messages ?? [])
      .map((msg) => msg.ruleId ?? "")
      .filter((id) => id.startsWith("forge-runtime/"));
  }

  it("RED: rejects raw setInterval, raw fetch, raw .animate, and layout thrashing in loops", async () => {
    expect(
      await runtimeRuleIds("export function f(): void { window.setInterval(() => {}, 100); }\n"),
    ).toContain("forge-runtime/no-raw-set-interval");
    expect(
      await runtimeRuleIds(
        'export async function f(): Promise<Response> { return fetch("/api/x"); }\n',
      ),
    ).toContain("forge-runtime/require-fetch-signal");
    expect(
      await runtimeRuleIds("export function f(el: HTMLElement): void { el.animate([], 100); }\n"),
    ).toContain("forge-runtime/no-raw-waapi-animate");
    expect(
      await runtimeRuleIds(
        "export function f(els: HTMLElement[]): void { for (const el of els) { const h = el.getBoundingClientRect().height; el.style.height = `${String(h)}px`; } }\n",
      ),
    ).toContain("forge-runtime/no-layout-thrash-in-loop");
  }, 15_000);

  it("GREEN: allows blessed async-runtime primitives and separated read/write loops", async () => {
    const clean = [
      'import { AsyncLoop, fetchWithTimeout } from "./async-runtime";',
      "export function ok(els: HTMLElement[]): AsyncLoop {",
      "  const heights = els.map((el) => el.getBoundingClientRect().height);",
      "  for (let i = 0; i < els.length; i += 1) {",
      "    const el = els[i]; if (el !== undefined) el.style.height = `${String(heights[i] ?? 0)}px`;",
      "  }",
      '  return new AsyncLoop({ intervalMs: 5000, run: async (signal) => { await fetchWithTimeout("/api/x", { signal }); } });',
      "}",
    ].join("\n");
    expect(await runtimeRuleIds(clean)).toEqual([]);
  }, 15_000);
});
