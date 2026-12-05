export interface TableColumnSpec {
  readonly key?: string;
  readonly className?: string;
}

export interface TableOptions {
  readonly className?: string;
  readonly explicitAriaRoles?: boolean;
}

export function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
}

function buildColgroup(columns: readonly TableColumnSpec[]): HTMLTableColElement {
  const colgroup = node("colgroup");
  for (const spec of columns) {
    const col = node("col");
    if (spec.className !== undefined) col.className = spec.className;
    colgroup.append(col);
  }
  return colgroup;
}

function applyCellMeta(
  cell: HTMLTableCellElement,
  spec: TableColumnSpec | undefined,
  explicitRoles: boolean,
  role: "columnheader" | "cell",
): void {
  if (explicitRoles) cell.setAttribute("role", role);
  if (spec?.className !== undefined) cell.className = spec.className;
  if (spec?.key !== undefined) cell.dataset["col"] = spec.key;
}

function buildTableHead(
  result: HTMLTableElement,
  headers: readonly string[],
  columns: readonly TableColumnSpec[] | undefined,
  explicitRoles: boolean,
): void {
  const thead = result.createTHead();
  if (explicitRoles) thead.setAttribute("role", "rowgroup");
  const heading = thead.insertRow();
  if (explicitRoles) heading.setAttribute("role", "row");
  for (const [index, label] of headers.entries()) {
    const cell = node("th", label);
    cell.scope = "col";
    applyCellMeta(cell, columns?.[index], explicitRoles, "columnheader");
    heading.append(cell);
  }
}

export function table(
  headers: readonly string[],
  rows: readonly (readonly (string | Node)[])[],
  columns?: readonly TableColumnSpec[],
  options?: TableOptions,
): HTMLElement {
  const explicitRoles = options?.explicitAriaRoles === true;
  const scroll = node("div");
  scroll.className = "ops-scroll";
  const result = node("table");
  if (options?.className !== undefined) result.className = options.className;
  if (explicitRoles) result.setAttribute("role", "table");
  if (columns !== undefined && columns.length > 0) {
    result.append(buildColgroup(columns));
  }
  buildTableHead(result, headers, columns, explicitRoles);
  const body = result.createTBody();
  if (explicitRoles) body.setAttribute("role", "rowgroup");
  for (const row of rows) {
    const tr = body.insertRow();
    if (explicitRoles) tr.setAttribute("role", "row");
    for (const [index, value] of row.entries()) {
      const td = tr.insertCell();
      applyCellMeta(td, columns?.[index], explicitRoles, "cell");
      td.append(value);
    }
  }
  scroll.append(result);
  return scroll;
}

/**
 * Make `parent`'s children equal `nodes` without detaching a node that is
 * already there. A node that stays keeps its focus, scroll position and any
 * React root mounted in it.
 */
export function placeChildren(parent: Element, nodes: readonly Node[]): void {
  const wanted = new Set(nodes);
  let cursor = parent.firstChild;
  for (const next of nodes) {
    while (cursor !== null && cursor !== next && !wanted.has(cursor)) {
      const stale = cursor;
      cursor = cursor.nextSibling;
      stale.remove();
    }
    if (cursor === next) cursor = cursor.nextSibling;
    else parent.insertBefore(next, cursor);
  }
  while (cursor !== null) {
    const stale = cursor;
    cursor = cursor.nextSibling;
    stale.remove();
  }
}

export function option(value: string, label: string): HTMLOptionElement {
  const item = node("option", label);
  item.value = value;
  return item;
}

export function qs<T extends Element>(
  root: ParentNode,
  selector: string,
  ctor: abstract new (...args: never[]) => T,
): T | null {
  const match = root.querySelector(selector);
  return match instanceof ctor ? match : null;
}

export function qsa<T extends Element>(
  root: ParentNode,
  selector: string,
  ctor: abstract new (...args: never[]) => T,
): T[] {
  const matches: T[] = [];
  for (const el of root.querySelectorAll(selector)) {
    if (el instanceof ctor) matches.push(el);
  }
  return matches;
}
