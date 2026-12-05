// Ratchet for the React + Tailwind migration (issue #146).
//
// Legacy stylesheets may only shrink. Each one has a line budget in
// legacy-css-budget.json; a file that grows, or a new stylesheet outside
// src/app/, fails the check. After deleting legacy CSS, run
// `npm run check:legacy-css -- --write` to lock in the smaller numbers.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const SRC_DIR = join(ROOT, "src");
const BUDGET_PATH = join(ROOT, "scripts", "legacy-css-budget.json");
const REACT_DIR = join(SRC_DIR, "app");

function walkCss(dir) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (full === REACT_DIR) continue;
    if (statSync(full).isDirectory()) results.push(...walkCss(full));
    else if (entry.endsWith(".css")) results.push(full);
  }
  return results;
}

function countLines(path) {
  const text = readFileSync(path, "utf8");
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

const actual = Object.fromEntries(
  walkCss(SRC_DIR)
    .map((path) => [relative(ROOT, path), countLines(path)])
    .sort(([a], [b]) => a.localeCompare(b)),
);

if (process.argv.includes("--write")) {
  writeFileSync(BUDGET_PATH, `${JSON.stringify(actual, null, 2)}\n`, "utf8");
  console.log(`Wrote ${relative(process.cwd(), BUDGET_PATH)}`);
  process.exit(0);
}

const budget = JSON.parse(readFileSync(BUDGET_PATH, "utf8"));
const problems = [];
for (const [file, lines] of Object.entries(actual)) {
  const allowed = budget[file];
  if (allowed === undefined) {
    problems.push(`${file}: new legacy stylesheet. Style React views with Tailwind in src/app/.`);
  } else if (lines > allowed) {
    problems.push(
      `${file}: ${String(lines)} lines, budget ${String(allowed)}. Legacy CSS may only shrink.`,
    );
  } else if (lines < allowed) {
    problems.push(
      `${file}: shrank to ${String(lines)} lines (budget ${String(allowed)}). Lock it in with --write.`,
    );
  }
}
for (const file of Object.keys(budget)) {
  if (actual[file] === undefined) {
    problems.push(`${file}: deleted but still budgeted. Lock it in with --write.`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  console.error("See frontend/AGENTS.md. Update with `npm run check:legacy-css -- --write`.");
  process.exit(1);
}
