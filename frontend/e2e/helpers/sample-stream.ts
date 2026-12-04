import type { Page } from "@playwright/test";

export async function mockSampleStream(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const stream = new Promise<EventTarget>((resolve) => {
      class MockEventSource extends EventTarget {
        constructor() {
          super();
          resolve(this);
        }

        close(): void {
          // No network connection to close.
        }
      }
      Object.defineProperty(window, "EventSource", { value: MockEventSource });
    });
    Object.defineProperty(window, "__pushTestSample", {
      value: async (data: string): Promise<void> => {
        // The application registers its listeners synchronously after construction.
        (await stream).dispatchEvent(new MessageEvent("sample", { data }));
      },
    });
  });
}

export async function pushSample(page: Page, sample: unknown): Promise<void> {
  await page.evaluate(async (data) => {
    const push = Reflect.get(window, "__pushTestSample") as unknown;
    if (typeof push !== "function") throw new Error("Sample stream mock is missing");
    await Reflect.apply(push, window, [data]);
  }, JSON.stringify(sample));
}
