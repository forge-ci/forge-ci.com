import { toBinary } from "@bufbuild/protobuf";
import type { Page } from "@playwright/test";

import {
  ColumnarHistoryResponseSchema,
  type ColumnarHistoryResponse,
} from "../../src/generated/telemetry_pb";

/**
 * Answer `/api/v2/history` the way a server without Protobuf history looks to the page: a
 * reply that is not Protobuf. The dashboard then loads JSON `/api/history`. A 404 would do
 * the same, but the browser logs every 404 as a console error, which the error guards of
 * these specs do not allow.
 */
export async function mockJsonOnlyHistory(page: Page): Promise<void> {
  await page.route("**/api/v2/history?**", (route) =>
    route.fulfill({ contentType: "text/plain", body: "no Protobuf history in this spec" }),
  );
}

/** Serve `history` as the Protobuf `/api/v2/history`. */
export async function mockColumnarHistory(
  page: Page,
  history: ColumnarHistoryResponse,
): Promise<void> {
  const body = Buffer.from(toBinary(ColumnarHistoryResponseSchema, history));
  await page.route("**/api/v2/history?**", (route) =>
    route.fulfill({ contentType: "application/x-protobuf", body }),
  );
}
