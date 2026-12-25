// The dashboard draws the same pixels from Protobuf `/api/v2/history` as from JSON
// `/api/history` (#230): one window, both wire formats, every chart tab compared.
import { create, toBinary } from "@bufbuild/protobuf";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { FIXTURE_NOW } from "../src/app/fixtures/git-ops";
import { dashboardInventory } from "../src/app/fixtures/hosts";
import { historyColumnar, historyJson } from "../src/app/fixtures/telemetry-history";
import { PowerProfile, StreamFrameSchema } from "../src/generated/telemetry_pb";
import { attachConsoleErrorGuard } from "./helpers/invariants";
import { mockColumnarHistory, mockJsonOnlyHistory } from "./helpers/telemetry";
import { prepareDashboard } from "./helpers/visual";

// Tab, panel id and the chart canvases the fixture fills there. A chart makes its canvas
// on its first draw, so the count says when every chart of the tab has drawn.
const TABS = [
  ["Utilization", "utilization", 14],
  ["Pressure", "pressure", 11],
  ["Block devices", "devices", 1],
  ["Hosts", "hosts", 0],
] as const;

interface Rendered {
  /** Per tab: the pixels of every chart canvas, in document order. */
  readonly canvases: Record<string, string[]>;
  /** Per tab: the text of the panel (legends, readouts, host cards, device controls). */
  readonly text: Record<string, string>;
  readonly requests: string[];
}

async function canvasPixels(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll("canvas")]
      .filter((canvas) => canvas.offsetParent !== null && canvas.width > 0)
      .map((canvas) => canvas.toDataURL()),
  );
}

/** The canvases once two reads in a row agree: the chart loop has caught up. */
async function settledCanvases(page: Page): Promise<string[]> {
  let previous = await canvasPixels(page);
  await expect
    .poll(async () => {
      const next = await canvasPixels(page);
      const same = next.length > 0 && JSON.stringify(next) === JSON.stringify(previous);
      previous = next;
      return same;
    })
    .toBe(true);
  return previous;
}

/** Load the dashboard on one wire format; with `expected`, wait for the same pixels. */
async function render(
  page: Page,
  format: "json" | "protobuf",
  expected?: Rendered,
): Promise<Rendered> {
  const requests: string[] = [];
  await prepareDashboard(page);
  await page.route("**/api/hosts", (route) =>
    route.fulfill({
      json: dashboardInventory.slice(0, 3).map((host) => ({
        host,
        online: true,
        last_seen: null,
        latest: null,
      })),
    }),
  );
  await page.route("**/api/history?**", (route) => route.fulfill({ json: historyJson() }));
  if (format === "protobuf") await mockColumnarHistory(page, historyColumnar());
  else await mockJsonOnlyHistory(page);
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/history")) requests.push(path);
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");

  const canvases: Record<string, string[]> = {};
  const text: Record<string, string> = {};
  for (const [tab, id, charts] of TABS) {
    await page.getByRole("tab", { name: tab, exact: true }).click();
    const panel = page.locator(`#panel-${id}`);
    await expect(panel).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(panel.locator("canvas")).toHaveCount(charts);
    const want = expected?.canvases[tab];
    if (charts === 0) {
      canvases[tab] = [];
    } else if (want === undefined) {
      canvases[tab] = await settledCanvases(page);
    } else {
      await expect.poll(() => canvasPixels(page), `${tab}: canvas pixels`).toEqual(want);
      canvases[tab] = want;
    }
    text[tab] = await panel.innerText();
  }
  return { canvases, text, requests };
}

test("charts render identically from Protobuf /api/v2/history and JSON /api/history", async ({
  browser,
}) => {
  const open = async (format: "json" | "protobuf", expected?: Rendered): Promise<Rendered> => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const guard = attachConsoleErrorGuard(page);
    const rendered = await render(page, format, expected);
    guard.assertNoErrors();
    await context.close();
    return rendered;
  };
  const json = await open("json");
  // Every chart of the Protobuf page reaches the pixels of the JSON page.
  const protobuf = await open("protobuf", json);

  // The Protobuf page never asks for the JSON history; the other one falls back to it.
  expect(protobuf.requests).toEqual(["/api/v2/history"]);
  expect(json.requests).toEqual(["/api/v2/history", "/api/history"]);

  // The fixture reaches every view: line charts, the stall chart, devices and host cards.
  expect(json.text["Utilization"]).toContain("Flush 45.00 f/s (11.25 ms)");
  expect(json.text["Block devices"]).toContain("Whole disks only.");
  expect(json.text["Hosts"]).toContain("dell-fsx3mn2");
  // A chart with lines differs from the empty plot next to it: something was drawn.
  expect(new Set(json.canvases["Utilization"]).size).toBeGreaterThan(5);

  for (const [tab] of TABS) expect(protobuf.text[tab], `${tab}: text`).toBe(json.text[tab]);
});

declare global {
  interface Window {
    streamUrls: string[];
    pushFrame: (data: string, id: string) => void;
  }
}

/** Replace EventSource: record each URL, fail the ones in `failing`, deliver pushed frames. */
async function mockEventSource(page: Page, failing: readonly string[]): Promise<void> {
  await page.addInitScript((failingUrls) => {
    let current: ((event: Event) => boolean) | undefined;
    window.streamUrls = [];
    window.pushFrame = (data, id): void => {
      current?.(new MessageEvent("frame", { data, lastEventId: id }));
    };
    class MockEventSource extends EventTarget {
      private readonly deliver = (event: Event): boolean => this.dispatchEvent(event);

      constructor(url: string) {
        super();
        window.streamUrls.push(url);
        queueMicrotask(() => {
          if (failingUrls.includes(url)) {
            this.dispatchEvent(new Event("error"));
            return;
          }
          current = this.deliver;
          this.dispatchEvent(new Event("open"));
        });
      }

      close(): void {
        if (current === this.deliver) current = undefined;
      }
    }
    Object.defineProperty(window, "EventSource", { value: MockEventSource });
  }, failing);
}

function frame(payload: Parameters<typeof create<typeof StreamFrameSchema>>[1]): string {
  return Buffer.from(toBinary(StreamFrameSchema, create(StreamFrameSchema, payload))).toString(
    "base64",
  );
}

async function openDashboard(page: Page): Promise<void> {
  await page.route("**/api/hosts", (route) =>
    route.fulfill({
      headers: { "X-Forge-Stream-Version": "e2e:1" },
      json: dashboardInventory.slice(0, 3).map((host) => ({
        host,
        online: true,
        last_seen: null,
        latest: null,
      })),
    }),
  );
  await page.route("**/api/history?**", (route) => route.fulfill({ json: historyJson() }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  await page.getByRole("tab", { name: "Hosts", exact: true }).click();
}

test("a server with Protobuf history streams base64 StreamFrames from /api/v2/stream", async ({
  page,
}) => {
  const guard = attachConsoleErrorGuard(page);
  await prepareDashboard(page);
  await mockEventSource(page, []);
  await mockColumnarHistory(page, historyColumnar());
  await openDashboard(page);
  await expect.poll(() => page.evaluate(() => window.streamUrls)).toEqual(["/api/v2/stream"]);

  const host = dashboardInventory[0]?.id ?? "";
  // On connect: a host's cold state, then its newest sample, under one cursor.
  const cold = frame({
    seq: 5n,
    payload: {
      case: "coldState",
      value: {
        hostId: host,
        power: { observedAt: FIXTURE_NOW, profile: PowerProfile.ECO, cpuPowerW: 211.5 },
      },
    },
  });
  const sample = frame({
    seq: 5n,
    payload: {
      case: "sample",
      value: {
        hostId: host,
        sample: {
          tsMs: BigInt((FIXTURE_NOW + 5) * 1000),
          cpuPct: 97.5,
          cpuCount: 64,
          load1: 61.25,
          memTotalBytes: BigInt(128 * 1024 ** 3),
          memUsedBytes: BigInt(96 * 1024 ** 3),
          uptimeS: 36_000,
          diagnostics: { cpu: { cpuTempMaxC: 91.5 } },
        },
      },
    },
  });
  await page.evaluate(
    ([coldFrame, sampleFrame]) => {
      window.pushFrame(coldFrame ?? "", "e2e:5");
      window.pushFrame(sampleFrame ?? "", "e2e:5");
    },
    [cold, sample],
  );
  const card = page.locator("#panel-hosts [data-ui=card]").first();
  // The sample reached the columnar store and the cold block the host's latest state.
  await expect(card).toContainText("91.5 °C");
  await expect(card).toContainText("96.0 GiB of 128 GiB");
  await expect(card).toContainText("212 W");
  await expect(card).toContainText("ProfileEco");
  guard.assertNoErrors();
});

test("a Protobuf stream that never opens falls back to JSON /api/stream", async ({ page }) => {
  await prepareDashboard(page);
  await mockEventSource(page, ["/api/v2/stream"]);
  await mockColumnarHistory(page, historyColumnar());
  await openDashboard(page);
  await expect
    .poll(() => page.evaluate(() => window.streamUrls))
    .toEqual(["/api/v2/stream", "/api/stream"]);
});

test("a server without Protobuf history keeps the JSON stream", async ({ page }) => {
  await prepareDashboard(page);
  await mockEventSource(page, []);
  await openDashboard(page);
  await expect.poll(() => page.evaluate(() => window.streamUrls)).toEqual(["/api/stream"]);
});
