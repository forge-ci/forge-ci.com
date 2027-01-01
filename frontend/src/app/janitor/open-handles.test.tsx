// @vitest-environment happy-dom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { JANITOR_NOW, janitorSummary } from "../fixtures/janitor";
import type { JanitorSummary } from "./model";
import { JanitorPanel } from "./view";

const reply = vi.hoisted(() => ({ summary: {} }));
vi.mock("../../api-validate", () => ({
  fetchValidatedJson: (): Promise<unknown> => Promise.resolve(reply.summary),
}));

function answer(extra: Record<string, string>): JanitorSummary {
  const summary = structuredClone(janitorSummary);
  const host = summary.hosts[0];
  const condition = host?.conditions[0];
  if (host === undefined || condition === undefined) throw new Error("missing host fixture");
  condition.kind = "open_handles_near_limit";
  condition.id = "builder[4123@88123]";
  condition.owner = "builder.service";
  condition.last_used_at = null;
  condition.size_bytes = null;
  condition.extra = { severity: "critical", handles: "3500", soft_limit: "4096" };
  host.extra = extra;
  return { now: JANITOR_NOW, open_conditions: 1, hosts: [host] };
}

beforeEach(() => {
  reply.summary = answer({ processes_read: "1810", processes_unreadable: "2", pass_ms: "41" });
});
afterEach(cleanup);

async function show(): Promise<HTMLElement> {
  render(<JanitorPanel isActive={() => true} onOpen={() => undefined} />);
  return await screen.findByRole("listitem", { name: /builder\[4123@88123\]/ });
}

test("a process near its limit is named in plain words", async () => {
  const item = await show();
  expect(within(item).getByText("Process near its open-file limit")).toBeTruthy();
  expect(within(item).getByText("Open handles").nextElementSibling?.textContent).toBe("3500");
  expect(within(item).getByText("Limit of the process").nextElementSibling?.textContent).toBe(
    "4096",
  );
  expect(within(item).queryByText("Size")).toBeNull();
});

test("the host says how many processes were checked and could not be read", async () => {
  await show();
  const facts = screen.getByLabelText("Last pass on Host A");
  expect(within(facts).getByText("Processes checked").nextElementSibling?.textContent).toBe("1810");
  expect(
    within(facts).getByText("Processes that could not be read").nextElementSibling?.textContent,
  ).toBe("2");
  expect(within(facts).queryByText("pass_ms")).toBeNull();
});
