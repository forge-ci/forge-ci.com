import type { Page } from "@playwright/test";

interface SampleUpdate {
  readonly host: string;
  readonly sample: Readonly<Record<string, unknown>>;
}

export async function mockSampleStream(page: Page, cached?: SampleUpdate): Promise<void> {
  await page.addInitScript((initial) => {
    const samples = new Map<string, SampleUpdate>();
    let sequence = 0;
    const subscribers = new Set<EventTarget>();
    const cursor = (): string => `test:${String(sequence)}`;

    const update = ({ host, sample }: SampleUpdate): void => {
      const previous = samples.get(host)?.sample;
      samples.set(host, { host, sample: { ...previous, ...sample } });
      sequence += 1;
      for (const subscriber of subscribers) {
        subscriber.dispatchEvent(
          new MessageEvent("sample", {
            data: JSON.stringify({ host, sample }),
            lastEventId: cursor(),
          }),
        );
      }
    };
    if (initial !== null) update(initial);

    class MockEventSource extends EventTarget {
      private closed = false;

      constructor() {
        super();
        queueMicrotask(() => {
          if (this.closed) return;
          const now = Date.now() / 1000;
          this.dispatchEvent(new Event("open"));
          this.dispatchEvent(
            new MessageEvent("snapshot", {
              lastEventId: cursor(),
              data: JSON.stringify({
                now,
                hosts: [...samples.values()].map(({ host, sample }) => ({
                  host: { id: host, label: host, role: "runner", location: "test" },
                  online: true,
                  last_seen: sample["ts"],
                  latest: sample,
                  admin_jobs: sample["admin_jobs"],
                })),
                gitops_version: null,
              }),
            }),
          );
          subscribers.add(this);
        });
      }

      close(): void {
        this.closed = true;
        subscribers.delete(this);
      }
    }
    Object.defineProperty(window, "EventSource", { value: MockEventSource });
    Object.defineProperty(window, "__pushTestSample", { value: update });
  }, cached ?? null);
}

export async function pushSample(page: Page, sample: SampleUpdate): Promise<void> {
  await page.evaluate((update) => {
    const push = Reflect.get(window, "__pushTestSample") as unknown;
    if (typeof push !== "function") throw new Error("Sample stream mock is missing");
    Reflect.apply(push, window, [update]);
  }, sample);
}
