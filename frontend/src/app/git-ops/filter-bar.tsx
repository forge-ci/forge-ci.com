// The Git Ops filter bar: Org, Repo, Host, Status and Ref selects, a search
// box and a button that clears them all.
import { useLayoutEffect, useRef, type ReactElement } from "react";

import { FILTER_DEFAULTS, FILTER_KEYS, FILTER_LABELS, type FilterKey } from "../../git-ops/state";
import { filterQuery, type FilterState } from "./filter-model";
import { FILTER_BUTTON, FILTER_INPUT, FILTER_LABEL } from "../ui/dashboard";
import { styles } from "./styles";

export interface FilterBarProps {
  readonly state: FilterState;
  readonly onSelect: (key: FilterKey, value: string) => void;
  readonly onSearch: (text: string) => void;
  readonly onClear: () => void;
}

export function FilterBar(props: FilterBarProps): ReactElement {
  const { state } = props;
  const search = useRef<HTMLInputElement>(null);
  // The box keeps its own text while the user types, which the state mirrors.
  // It is overwritten only when the state changes from outside (URL, Clear).
  useLayoutEffect(() => {
    const box = search.current;
    if (box !== null && box.value !== state.search) box.value = state.search;
  }, [state.search]);

  return (
    <>
      {FILTER_KEYS.map((key) => (
        <label
          key={key}
          className={FILTER_LABEL}
          data-active={state.values[key] !== FILTER_DEFAULTS[key]}
        >
          {FILTER_LABELS[key]}
          <select
            className={styles.filterSelect}
            value={state.values[key]}
            onChange={(event) => {
              props.onSelect(key, event.currentTarget.value);
            }}
          >
            {state.options[key].map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      ))}
      <input
        ref={search}
        type="search"
        className={`${styles.control} ${FILTER_INPUT}`}
        placeholder="Search jobs (/) · repo: job: actor:"
        title="Filter qualifiers: repo:, job:, actor:, workflow:, ref:, host: (press / to focus)"
        aria-label="Search jobs"
        maxLength={200}
        onInput={(event) => {
          props.onSearch(event.currentTarget.value);
        }}
      />
      <button
        type="button"
        className={`${styles.control} ${FILTER_BUTTON}`}
        hidden={filterQuery(state).size === 0}
        onClick={props.onClear}
      >
        Clear filters
      </button>
    </>
  );
}
