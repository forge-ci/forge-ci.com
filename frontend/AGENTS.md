# Frontend guide

The dashboard is moving from hand-built DOM to React 19 + Tailwind v4, one view per PR
(issue #146). Until that is finished the two live side by side.

## Layout

| Path                       | What lives there                                                                                                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/app/`                 | All React code. New views go here.                                                                                                                                                 |
| `src/app/island.tsx`       | `mountIsland()`: mount a React view inside a page a legacy module owns.                                                                                                            |
| `src/app/git-ops/`         | Git Ops: the Jobs status area, KPI cards, filter bar and activity view (toolbar, queue, By host, By org, finished), Fleet policy and Audit, mounted as islands.                    |
| `src/app/artifacts/`       | The Artifact Cache card and its summary strip.                                                                                                                                     |
| `src/app/attestations/`    | The Attestations tab: summary, pipeline panel, filter bar, the two tables and their inspectors.                                                                                    |
| `src/app/net-downloads/`   | Network downloads: the Top 3 hover cards and the pinned dialog.                                                                                                                    |
| `src/app/shell/`           | Dashboard chrome: header, tab strip (`mountTabs`), view-history buttons, time window control, chart card heads and footer.                                                         |
| `src/app/run-views/`       | Run explorer (`/v2`): the snapshot pages, live activity, artifact transfer chips, fleet memory, memory profiles and the virtualized log panels (`logPanel()` over `log-store.ts`). |
| `src/app/hosts/`           | The Hosts tab: host cards and the latest-values table rows.                                                                                                                        |
| `src/app/operator/`        | The operator console (`/v2/operator`): one Zustand store and one component per section.                                                                                            |
| `src/app/tenant/`          | The tenant console (`/tenant`): `store.ts` holds the data and the actions, `page.tsx` renders them.                                                                                |
| `src/app/utilization/`     | The runner summary on the Utilization tab, the admin droplet details and the connection pill.                                                                                      |
| `src/app/stream/`          | `/api/stream` version reducer (`version.ts`) and Zustand store.                                                                                                                    |
| `src/app/fixtures/`        | Typed mock payloads shared by Vitest and Playwright.                                                                                                                               |
| `src/app/styles/theme.css` | Tailwind setup all pages share: theme aliases, breakpoints, custom utilities.                                                                                                      |
| `src/app/styles/`          | One stylesheet per kind of page: `dashboard.css`, `document.css` (run explorer and consoles) and `static.css` (sign-in and pairing pages). `tailwind.css` lists the React sources. |
| `src/styles/tokens.css`    | The only place raw colors are allowed. Light and dark values.                                                                                                                      |
| `src/*.ts`, `src/git-ops/` | Legacy modules. Port them; do not add features to them.                                                                                                                            |
| `e2e/`                     | Playwright specs. `e2e/visual/` holds screenshot specs.                                                                                                                            |

## Rules

- **Stream versions.** Never compare `{epoch, sequence}` by hand. Use `reduceStreamEvent`,
  `shouldApplyHosts`, `shouldApplyHistory` and `isStaleResponse` from `src/app/stream/version.ts`.
- **History is columns, not objects.** `src/telemetry-store.ts` keeps each host's two hours as
  typed arrays. Charts read values by row index (`series.metric`, `series.counter`, `series.vm`,
  `series.deviceValue`); `series.at(i)` builds a `Sample` for one row and is for a hover or the
  latest value only. Never keep a `Sample[]` of history. Protobuf bytes are decoded in
  `src/telemetry-wire.ts` and nowhere else.
- **One stream connection per page.** The page's `ManagedEventSource` reports into
  `streamStore`. Views read it with `useStreamStore(selector)`; they do not open `/api/stream`.
- **Keys, not positions.** Render lists with stable React keys (job key, host id) so focus,
  selection and animations survive a refresh.
- **Colors come from tokens.** Use the Tailwind names in `theme.css` (`bg-surface`,
  `text-ink-muted`, `border-line`). They follow light and dark mode on their own. Add a token to
  `tokens.css` first if one is missing.
- **Breakpoints** are the max-width variants `phone:` (560), `compact:` (640), `cards:` (720),
  `tablet:` (900) and `laptop:` (1020). Tailwind's `sm:`/`md:` scale is disabled.
- **Utility names are scanned from every non-test `.tsx` file as plain text.** A bare word such as
  `container` or `hidden` in code emits that utility. Never give a legacy element a class name that
  is also a Tailwind utility.
- **Spacing steps are 4px**: `p-3` is 12px, `gap-2` is 8px.
- **Tree indentation** is `tree-inset-<depth>` (12px gutter plus 16px per level) and
  `tree-guide-<depth>`, both defined once in `theme.css`. Do not hard-code the 16px anywhere else.
- **Preflight is on for the dashboard and the document pages.** No browser default styles an
  element: a bare `<p>` has no margin, a bare `<h3>` is plain text, a `<button>` inherits the
  page font. On `/v2`, the operator console and the tenant console use the components in
  `src/app/ui/document.tsx` (`H1`, `P`, `Ul`, `A`, `Button`, `Input`, `Table` and so on) instead
  of bare tags. On the dashboard give every element its classes. The sign-in and pairing pages
  (`static.css`) have no preflight.
- **Where the dashboard was built on a browser default, it says so.** `NATIVE_FONT`, `CODE`,
  `LINK_COLOR`, `PLACEHOLDER` and `NATIVE_SELECT` in `src/app/ui/dashboard.ts` hand an element
  back the browser's own value with `revert`. They keep the look from before preflight. A new
  control does not need them: let it inherit the page font.
- **Class lists that several dashboard views share** are constants in `src/app/ui/dashboard.ts`
  (`CARD`, `H2`, `PILL`, `TILE_LABEL`, `SCROLL` and so on). No element gets its look from a tag
  or class selector: an `h2` without `H2` is unstyled. Never put two utilities for the same
  property on one element; use the `_BASE` constant and add the one you want.
- **Hooks for tests are `data-*` attributes**, not class names: `data-chip`, `data-log`,
  `data-limit`.
- **CSP is `style-src 'self'; script-src 'self'`.** No library that injects `<style>` or
  `<script>` tags at runtime. React's `style` prop is fine. Check every new UI dependency.
- **No hand-written stylesheets.** `npm run check:legacy-css` fails when a CSS file appears
  outside `src/app/`, other than `tokens.css` and `layers.css`.
- **Accessibility.** Toggles are real `<button>`s with `aria-expanded`. Git Ops group headers
  are whole-row buttons and each hierarchy level is indented 16px (#144, #145).
- **Islands own their container.** The legacy owner renders nothing else into it and tells the
  island about row state it used to write into the DOM (see `markCompleted` in
  `activity-island.tsx`).
- **Imperative code** is only for canvas charts and Web Animations, behind a ref. Undo any DOM
  write inside React-rendered nodes before React renders them again.

## Porting a view

1. Add a screenshot spec in `e2e/visual/` for the legacy view and commit its baselines.
2. Port the view to `src/app/`. The baselines must still pass; update one only for an intended
   change and say why in the PR.
3. Delete the legacy module.

## Commands

Run from `frontend/`.

| Command                      | What it does                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------ |
| `npm run check`              | Prettier, generated types, stylesheet check, `tsc`, ESLint, Stylelint, Vitest. |
| `npm test`                   | Vitest only.                                                                   |
| `npm run test:browser`       | Playwright behavior and axe specs. Screenshot specs are skipped.               |
| `npm run test:visual`        | Screenshot specs, inside the Docker image that gates deploys.                  |
| `npm run test:visual:update` | Rewrite screenshot baselines after an intended visual change.                  |
| `docker build .` (repo root) | The full gate, as Render runs it. Includes the screenshot specs.               |

Screenshots only match inside the Docker image because fonts and the Chromium build differ on
developer machines. Never commit a baseline produced any other way.

The image build runs `scripts/gate.sh`. It first prints how many CPUs the container can really
use, then a `gate stats` line after each phase: wall time, what the machine's CPUs did, bytes
written, and time stalled on CPU, IO and memory. Read those lines first when a gate turns slow
or flaky.

Browser specs run with Playwright's default worker count: half of the CPUs the container sees.
Render's builder shows 48 CPUs and lets a build use about 4, so 24 browsers share 4 CPUs and
a spec runs several times slower there than on a developer machine. A spec must therefore not
depend on how fast the machine is:

- Do not assert on wall-clock time. For "fast enough" and "stays responsive" checks, measure
  CPU time with `measurePageWork()` from `e2e/helpers/page-work.ts`.
- Do not count requests, or measure an animation, while the page's timers run on real time.
  Stop the page clock first (`page.clock.install()`, then `page.clock.pauseAt()`) and move it
  with `page.clock.fastForward()`, or check the behavior in Vitest with fake timers.
- The timeouts in `playwright.config.ts` only end a spec that hangs. Do not lower them to make
  a spec "fast".
- Keep scratch files off the disk: the gate mounts `/tmp` and the caches under `node_modules`
  as memory.
