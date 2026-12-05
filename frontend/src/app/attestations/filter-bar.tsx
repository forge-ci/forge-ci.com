// The filter row above the Attestations tables.
import { useLayoutEffect, useRef, type ReactElement } from "react";

import { FILTER_BUTTON, FILTER_INPUT, FILTER_LABEL } from "../ui/dashboard";
import {
  type FilterOptions,
  type FilterState,
  hasActiveFilters,
  VIEW_OPTIONS,
} from "./tables-model";

const CONTROL =
  "rounded-md border border-line bg-surface px-[9px] py-[5px] font-[family-name:inherit] text-[13px] leading-[inherit] text-inherit placeholder:text-[color:revert]";

export type FacetKey = "view" | "repo" | "worker" | "action";

/** A selected value that is no longer offered stays listed, so the select can show it. */
function withSelected(
  options: readonly (readonly [string, string])[],
  selected: string,
): readonly (readonly [string, string])[] {
  return options.some(([value]) => value === selected)
    ? options
    : [...options, [selected, selected]];
}

function Facet(props: {
  readonly label: string;
  readonly value: string;
  readonly options: readonly (readonly [string, string])[];
  readonly onChange: (value: string) => void;
}): ReactElement {
  return (
    <label
      className={`${FILTER_LABEL} compact:min-w-0 compact:justify-between compact:py-0.5 compact:pr-1.5 compact:pl-2.5`}
    >
      {props.label}
      <select
        className="max-w-[min(210px,60vw)] rounded-md border-0 bg-transparent px-[3px] py-[5px] font-[family-name:inherit] text-[13px] leading-[inherit] text-ink compact:max-w-full compact:min-w-0 compact:flex-auto"
        value={props.value}
        onChange={(event) => {
          props.onChange(event.currentTarget.value);
        }}
      >
        {withSelected(props.options, props.value).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
    </label>
  );
}

const all = (values: readonly string[]): (readonly [string, string])[] => [
  ["", "All"],
  ...values.map((value) => [value, value] as const),
];

export interface FilterBarProps {
  readonly filter: FilterState;
  readonly options: FilterOptions;
  /** Bumped by Clear, so the search box is emptied even while its debounce is pending. */
  readonly clearRevision: number;
  readonly onFacet: (key: FacetKey, value: string) => void;
  readonly onSearch: (text: string) => void;
  readonly onClear: () => void;
}

export function FilterBar(props: FilterBarProps): ReactElement {
  const { filter, options } = props;
  const search = useRef<HTMLInputElement>(null);
  // The box owns its text while the user types; only Clear overwrites it.
  useLayoutEffect(() => {
    if (search.current !== null && props.clearRevision > 0) search.current.value = "";
  }, [props.clearRevision]);
  const facet =
    (key: FacetKey) =>
    (value: string): void => {
      props.onFacet(key, value);
    };
  return (
    <>
      <Facet label="View" value={filter.view} options={VIEW_OPTIONS} onChange={facet("view")} />
      <Facet
        label="Repo"
        value={filter.repo}
        options={all(options.repos)}
        onChange={facet("repo")}
      />
      <Facet
        label="Worker"
        value={filter.worker}
        options={all(options.workers)}
        onChange={facet("worker")}
      />
      <Facet
        label="Action"
        value={filter.action}
        options={all(options.actions)}
        onChange={facet("action")}
      />
      <input
        ref={search}
        type="search"
        className={`${CONTROL} ${FILTER_INPUT} compact:col-span-full compact:w-full`}
        placeholder="Search repo, branch, commit, crate, action, worker…"
        aria-label="Search attestations"
        maxLength={200}
        onInput={(event) => {
          props.onSearch(event.currentTarget.value);
        }}
      />
      <button
        type="button"
        className={`${CONTROL} ${FILTER_BUTTON} cursor-pointer disabled:cursor-default disabled:opacity-50 compact:col-span-full compact:justify-self-start`}
        disabled={!hasActiveFilters(filter)}
        onClick={props.onClear}
      >
        Clear filters
      </button>
    </>
  );
}
