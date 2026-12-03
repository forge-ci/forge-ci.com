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
    const colgroup = node("colgroup");
    for (const spec of columns) {
      const col = node("col");
      if (spec.className !== undefined) col.className = spec.className;
      colgroup.append(col);
    }
    result.append(colgroup);
  }
  const thead = result.createTHead();
  if (explicitRoles) thead.setAttribute("role", "rowgroup");
  const heading = thead.insertRow();
  if (explicitRoles) heading.setAttribute("role", "row");
  for (const [index, label] of headers.entries()) {
    const cell = node("th", label);
    cell.scope = "col";
    if (explicitRoles) cell.setAttribute("role", "columnheader");
    const spec = columns?.[index];
    if (spec?.className !== undefined) cell.className = spec.className;
    if (spec?.key !== undefined) cell.dataset["col"] = spec.key;
    heading.append(cell);
  }
  const body = result.createTBody();
  if (explicitRoles) body.setAttribute("role", "rowgroup");
  for (const row of rows) {
    const tr = body.insertRow();
    if (explicitRoles) tr.setAttribute("role", "row");
    for (const [index, value] of row.entries()) {
      const td = tr.insertCell();
      if (explicitRoles) td.setAttribute("role", "cell");
      const spec = columns?.[index];
      if (spec?.className !== undefined) td.className = spec.className;
      if (spec?.key !== undefined) td.dataset["col"] = spec.key;
      td.append(value);
    }
  }
  scroll.append(result);
  return scroll;
}

export function option(value: string, label: string): HTMLOptionElement {
  const item = node("option", label);
  item.value = value;
  return item;
}
