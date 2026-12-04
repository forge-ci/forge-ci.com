import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import { describe, expect, it } from "vitest";

describe("ESLint enforcement: forge-runtime plugin", () => {
  const frontendRoot = new URL("..", import.meta.url).pathname;
  const nonBlessedFile = new URL("./git-ops.ts", import.meta.url).pathname;
  const eslint = new ESLint({
    cwd: frontendRoot,
    // These rules inspect syntax only. The frontend gate type-checks separately.
    overrideConfig: tseslint.configs.disableTypeChecked,
  });

  async function runtimeRuleIds(code: string): Promise<string[]> {
    const [result] = await eslint.lintText(code, { filePath: nonBlessedFile });
    return (result?.messages ?? [])
      .map((msg) => msg.ruleId ?? "")
      .filter((id) => id.startsWith("forge-runtime/"));
  }

  it("RED: rejects raw setInterval, raw fetch, raw .animate, and layout thrashing in loops", async () => {
    const violations = await runtimeRuleIds(
      [
        "export function tick(): void { window.setInterval(() => {}, 100); }",
        'export async function request(): Promise<Response> { return fetch("/api/x"); }',
        "export function animate(el: HTMLElement): void { el.animate([], 100); }",
        "export function resize(els: HTMLElement[]): void { for (const el of els) { const h = el.getBoundingClientRect().height; el.style.height = `${String(h)}px`; } }",
      ].join("\n"),
    );
    expect(violations).toEqual([
      "forge-runtime/no-raw-set-interval",
      "forge-runtime/require-fetch-signal",
      "forge-runtime/no-raw-waapi-animate",
      "forge-runtime/no-layout-thrash-in-loop",
    ]);
  });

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
  });
});
