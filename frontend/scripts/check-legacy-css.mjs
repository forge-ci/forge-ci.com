// Keeps the legacy stylesheets from coming back (issue #146).
//
// The migration to React and Tailwind deleted every hand-written stylesheet. A view gets its
// look from utilities in its own markup, and the Tailwind setup lives in src/app/styles/.
// Outside src/app/ only the design tokens and the layer order may be CSS files.
import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const SRC_DIR = join(ROOT, "src");
const REACT_DIR = join(SRC_DIR, "app");
const ALLOWED = new Set(["src/styles/layers.css", "src/styles/tokens.css"]);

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

const extra = walkCss(SRC_DIR)
  .map((path) => relative(ROOT, path))
  .filter((file) => !ALLOWED.has(file))
  .sort();

if (extra.length > 0) {
  for (const file of extra) {
    console.error(`${file}: stylesheet outside src/app/. Style the view with Tailwind utilities.`);
  }
  console.error("See frontend/AGENTS.md.");
  process.exit(1);
}
