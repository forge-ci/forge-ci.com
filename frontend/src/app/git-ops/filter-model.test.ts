import { expect, it } from "vitest";

import { validateJsonValue } from "../../api-validate";
import { JobsFeedSchema } from "../../git-ops/schemas";
import { activeJobsFeed } from "../fixtures/git-ops";
import {
  EMPTY_FILTERS,
  filterQuery,
  filtersFromParams,
  syncFilters,
  withFilterValue,
  withRepository,
} from "./filter-model";

const feed = validateJsonValue(activeJobsFeed(), JobsFeedSchema, "fixture");
const values = (list: readonly (readonly [string, string])[]): string[] =>
  list.map(([value]) => value);

it("starts with the defaults and offers what the feed lists", () => {
  const state = syncFilters(EMPTY_FILTERS, feed, new URLSearchParams());
  expect(state.values).toEqual({ org: "", repo: "", host: "", status: "active", ref: "" });
  expect(values(state.options.org)).toEqual(["", "forge-ci", "talos-hq"]);
  expect(values(state.options.repo)).toEqual([
    "",
    "forge-ci/forge-ci.com",
    "forge-ci/soldr",
    "talos-hq/clud",
  ]);
  expect(filterQuery(state).toString()).toBe("");
});

it("limits repositories to the selected organization and drops a repository outside it", () => {
  const selected = new URLSearchParams({ org: "talos-hq", repo: "forge-ci/soldr" });
  const state = syncFilters(EMPTY_FILTERS, feed, selected);
  expect(values(state.options.repo)).toEqual(["", "talos-hq/clud"]);
  expect(state.values.repo).toBe("");
  expect(filterQuery(state).toString()).toBe("org=talos-hq");
});

it("keeps a selected value the feed no longer lists", () => {
  const state = syncFilters(EMPTY_FILTERS, feed, new URLSearchParams({ host: "dell-gone" }));
  expect(state.values.host).toBe("dell-gone");
  expect(values(state.options.host)).toContain("dell-gone");
});

it("reads URL parameters, ignoring unknown statuses and trimming the search", () => {
  const params = new URLSearchParams({ status: "bogus", ref: "pr", q: "  job:linux " });
  const state = filtersFromParams(EMPTY_FILTERS, params, feed);
  expect(state.values.status).toBe("active");
  expect(state.values.ref).toBe("pr");
  expect(state.search).toBe("  job:linux ");
  expect(filterQuery(state).toString()).toBe("ref=pr&q=job%3Alinux");

  const long = filtersFromParams(
    EMPTY_FILTERS,
    new URLSearchParams({ org: "x".repeat(150) }),
    feed,
  );
  expect(long.values.org).toHaveLength(100);
});

it("narrows to one repository and its organization", () => {
  const base = syncFilters(EMPTY_FILTERS, feed, new URLSearchParams());
  const state = withRepository(withFilterValue(base, "status", "failed"), "talos-hq/clud");
  expect(filterQuery(state).toString()).toBe("org=talos-hq&repo=talos-hq%2Fclud&status=failed");
  expect(values(state.options.repo)).toEqual(["talos-hq/clud"]);

  // An organization the feed does not list cannot be selected.
  const unknown = withRepository(base, "elsewhere/thing");
  expect(unknown.values.org).toBe("");
  expect(unknown.values.repo).toBe("elsewhere/thing");
});
