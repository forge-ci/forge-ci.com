// @ts-check
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import prettier from "eslint-config-prettier";
import jsxA11y from "eslint-plugin-jsx-a11y";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

const BANNED_DATE_METHODS = new Set([
  "toLocaleTimeString",
  "toLocaleDateString",
  "toTimeString",
  "toDateString",
  "toUTCString",
  "toISOString",
  "toGMTString",
  "getHours",
  "getUTCHours",
  "getMinutes",
  "getUTCMinutes",
  "getSeconds",
  "getUTCSeconds",
  "getMilliseconds",
  "getUTCMilliseconds",
  "getDate",
  "getUTCDate",
  "getDay",
  "getUTCDay",
  "getMonth",
  "getUTCMonth",
  "getFullYear",
  "getUTCFullYear",
  "getTimezoneOffset",
]);

/**
 * @typedef {{
 *   type: string;
 *   name?: string;
 *   value?: unknown;
 *   computed?: boolean;
 *   object?: AstNode;
 *   property?: AstNode;
 *   callee?: AstNode;
 *   arguments?: AstNode[];
 * }} AstNode
 */

/**
 * @typedef {{
 *   getSymbol?: () => { getName: () => string } | undefined;
 *   isUnion?: () => boolean;
 *   types?: TsTypeLike[];
 *   flags?: number;
 * }} TsTypeLike
 */

/**
 * @typedef {{
 *   program?: {
 *     getTypeChecker: () => {
 *       getTypeAtLocation: (tsNode: unknown) => TsTypeLike;
 *     };
 *   };
 *   esTreeNodeToTSNodeMap?: WeakMap<object, unknown>;
 * }} ParserServicesLike
 */

/**
 * @param {AstNode | undefined} node
 * @returns {string | null}
 */
function getMemberPropertyName(node) {
  if (node?.type !== "MemberExpression") return null;
  if (node.computed === false && node.property?.type === "Identifier") {
    return node.property.name ?? null;
  }
  if (
    node.computed === true &&
    node.property?.type === "Literal" &&
    typeof node.property.value === "string"
  ) {
    return node.property.value;
  }
  return null;
}

/**
 * @param {AstNode | undefined} node
 * @returns {boolean}
 */
function isNewDateExpression(node) {
  return (
    node?.type === "NewExpression" &&
    node.callee?.type === "Identifier" &&
    node.callee.name === "Date"
  );
}

/**
 * @param {AstNode | undefined} node
 * @returns {boolean}
 */
function isIntlDateTimeFormat(node) {
  if (node?.type !== "MemberExpression") return false;
  if (getMemberPropertyName(node) !== "DateTimeFormat") return false;
  const obj = node.object;
  if (obj?.type === "Identifier" && obj.name === "Intl") return true;
  if (obj?.type === "MemberExpression" && getMemberPropertyName(obj) === "Intl") return true;
  return false;
}

/**
 * @param {TsTypeLike | undefined} type
 * @returns {boolean}
 */
function typeContainsDate(type) {
  if (type === undefined) return false;
  if (type.isUnion?.() === true && Array.isArray(type.types)) {
    return type.types.some((member) => typeContainsDate(member));
  }
  return type.getSymbol?.()?.getName() === "Date";
}

/**
 * @param {TsTypeLike | undefined} type
 * @returns {boolean}
 */
function typeContainsString(type) {
  if (type === undefined) return false;
  if (type.isUnion?.() === true && Array.isArray(type.types)) {
    return type.types.some((member) => typeContainsString(member));
  }
  // TypeScript TypeFlags.String (4) | TypeFlags.StringLiteral (128) | TypeFlags.TemplateLiteral (134217728)
  const flags = type.flags ?? 0;
  return (flags & (4 | 128 | 134217728)) !== 0;
}

/**
 * @param {ParserServicesLike | undefined} services
 * @param {AstNode | undefined} node
 * @returns {TsTypeLike | undefined}
 */
function getTsType(services, node) {
  if (node === undefined || services?.program === undefined) return undefined;
  const tsNode = services.esTreeNodeToTSNodeMap?.get(node);
  if (tsNode === undefined) return undefined;
  return services.program.getTypeChecker().getTypeAtLocation(tsNode);
}

/** @type {import("eslint").ESLint.Plugin} */
const forgeTimePlugin = {
  rules: {
    "use-blessed-time-api": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Enforce using the single blessed time-display and timestamp-parsing API in src/time.ts.",
        },
        schema: [],
        messages: {
          bannedDateMethod:
            "Use the blessed time-display API in src/time.ts instead of Date.prototype.{{method}}().",
          bannedDateLocaleString:
            "Use formatDateTime() or formatClock() from src/time.ts instead of Date.prototype.toLocaleString().",
          bannedDateParse:
            "Use parseUtcTimestampMs() or parseLocalDateTimeInput() from src/time.ts instead of Date.parse().",
          bannedNewDateString:
            "Use parseUtcTimestampMs() or parseLocalDateTimeInput() from src/time.ts instead of new Date(string).",
          bannedIntlDateTimeFormat:
            "Use the blessed time-display API in src/time.ts instead of Intl.DateTimeFormat.",
        },
      },
      create(context) {
        const services = /** @type {{ parserServices?: ParserServicesLike }} */ (
          /** @type {unknown} */ (context.sourceCode)
        ).parserServices;

        /**
         * @param {AstNode | undefined} objectNode
         * @returns {boolean}
         */
        function isDateObject(objectNode) {
          if (isNewDateExpression(objectNode)) return true;
          const tsType = getTsType(services, objectNode);
          return typeContainsDate(tsType);
        }

        return {
          /** @param {AstNode} node */
          CallExpression(node) {
            if (isIntlDateTimeFormat(node.callee)) {
              context.report({
                node: /** @type {never} */ (node),
                messageId: "bannedIntlDateTimeFormat",
              });
              return;
            }
            if (node.callee?.type !== "MemberExpression") return;
            const prop = getMemberPropertyName(node.callee);
            if (prop === null) return;

            if (
              prop === "parse" &&
              node.callee.object?.type === "Identifier" &&
              node.callee.object.name === "Date"
            ) {
              context.report({ node: /** @type {never} */ (node), messageId: "bannedDateParse" });
              return;
            }

            if (prop === "toLocaleString") {
              if (isDateObject(node.callee.object)) {
                context.report({
                  node: /** @type {never} */ (node),
                  messageId: "bannedDateLocaleString",
                });
              }
              return;
            }

            if (BANNED_DATE_METHODS.has(prop)) {
              const hasTypeInfo = services?.program !== undefined;
              if (isDateObject(node.callee.object) || !hasTypeInfo) {
                context.report({
                  node: /** @type {never} */ (node),
                  messageId: "bannedDateMethod",
                  data: { method: prop },
                });
              }
            }
          },

          /** @param {AstNode} node */
          NewExpression(node) {
            if (isIntlDateTimeFormat(node.callee)) {
              context.report({
                node: /** @type {never} */ (node),
                messageId: "bannedIntlDateTimeFormat",
              });
              return;
            }
            if (
              node.callee?.type === "Identifier" &&
              node.callee.name === "Date" &&
              node.arguments?.length === 1
            ) {
              const arg = node.arguments[0];
              const isStringAst =
                (arg?.type === "Literal" && typeof arg.value === "string") ||
                arg?.type === "TemplateLiteral";
              const isStringType = typeContainsString(getTsType(services, arg));
              if (isStringAst || isStringType) {
                context.report({
                  node: /** @type {never} */ (node),
                  messageId: "bannedNewDateString",
                });
              }
            }
          },
        };
      },
    },
  },
};

/** @type {import("eslint").ESLint.Plugin} */
const forgeApiPlugin = {
  rules: {
    "no-unchecked-response-json": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Require runtime schema validation via src/api-validate.ts instead of raw Response.json() or JSON.parse().",
        },
        schema: [],
        messages: {
          bannedResponseJson:
            "Use fetchValidatedJson() or readResponseJsonValidated() from src/api-validate.ts instead of raw .json().",
          bannedJsonParse:
            "Use parseValidatedJson() from src/api-validate.ts instead of raw JSON.parse().",
        },
      },
      create(context) {
        return {
          /** @param {AstNode} node */
          CallExpression(node) {
            if (node.callee?.type !== "MemberExpression") return;
            const prop = getMemberPropertyName(node.callee);
            if (prop === "json") {
              context.report({
                node: /** @type {never} */ (node),
                messageId: "bannedResponseJson",
              });
              return;
            }
            if (
              prop === "parse" &&
              node.callee.object?.type === "Identifier" &&
              node.callee.object.name === "JSON"
            ) {
              context.report({
                node: /** @type {never} */ (node),
                messageId: "bannedJsonParse",
              });
            }
          },
        };
      },
    },
  },
};

/** @type {import("eslint").ESLint.Plugin} */
const forgeRuntimePlugin = {
  rules: {
    "no-raw-set-interval": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Require visibility-aware AsyncLoop from src/async-runtime.ts instead of raw setInterval().",
        },
        schema: [],
        messages: {
          banned:
            "Use AsyncLoop from src/async-runtime.ts instead of raw setInterval() so periodic tasks pause when hidden and dispose cleanly.",
        },
      },
      create(context) {
        return {
          /** @param {AstNode} node */
          CallExpression(node) {
            if (node.callee?.type === "Identifier" && node.callee.name === "setInterval") {
              context.report({ node: /** @type {never} */ (node), messageId: "banned" });
              return;
            }
            if (
              node.callee?.type === "MemberExpression" &&
              getMemberPropertyName(node.callee) === "setInterval" &&
              node.callee.object?.type === "Identifier" &&
              (node.callee.object.name === "window" || node.callee.object.name === "globalThis")
            ) {
              context.report({ node: /** @type {never} */ (node), messageId: "banned" });
            }
          },
        };
      },
    },
    "require-fetch-signal": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Require fetchWithTimeout() from src/async-runtime.ts instead of raw fetch() so every request has a timeout and AbortSignal.",
        },
        schema: [],
        messages: {
          banned:
            "Use fetchWithTimeout() from src/async-runtime.ts instead of raw fetch() so requests cannot hang indefinitely.",
        },
      },
      create(context) {
        return {
          /** @param {AstNode} node */
          CallExpression(node) {
            if (node.callee?.type === "Identifier" && node.callee.name === "fetch") {
              context.report({ node: /** @type {never} */ (node), messageId: "banned" });
              return;
            }
            if (
              node.callee?.type === "MemberExpression" &&
              getMemberPropertyName(node.callee) === "fetch" &&
              node.callee.object?.type === "Identifier" &&
              (node.callee.object.name === "window" || node.callee.object.name === "globalThis")
            ) {
              context.report({ node: /** @type {never} */ (node), messageId: "banned" });
            }
          },
        };
      },
    },
    "no-raw-waapi-animate": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Restrict Element.prototype.animate() to src/git-ops-job-motion.ts so Web Animations are always capped, reduced-motion gated, and cancelled.",
        },
        schema: [],
        messages: {
          banned:
            "Use src/git-ops-job-motion.ts instead of calling .animate() directly so animations are bounded and cancelled cleanly.",
        },
      },
      create(context) {
        return {
          /** @param {AstNode} node */
          CallExpression(node) {
            if (
              node.callee?.type === "MemberExpression" &&
              getMemberPropertyName(node.callee) === "animate"
            ) {
              context.report({ node: /** @type {never} */ (node), messageId: "banned" });
            }
          },
        };
      },
    },
    "no-layout-thrash-in-loop": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Prevent interleaving layout-forcing DOM reads with DOM/style writes inside the same loop.",
        },
        schema: [],
        messages: {
          thrash:
            "Avoid mixing layout reads ({{read}}) with DOM/style writes ({{write}}) inside the same loop; batch reads before writes.",
        },
      },
      create(context) {
        const LAYOUT_READ_CALLS = new Set([
          "getBoundingClientRect",
          "getClientRects",
          "getComputedStyle",
        ]);
        const LAYOUT_READ_PROPS = new Set([
          "offsetWidth",
          "offsetHeight",
          "offsetTop",
          "offsetLeft",
          "clientWidth",
          "clientHeight",
          "scrollWidth",
          "scrollHeight",
        ]);
        const DOM_WRITE_CALLS = new Set([
          "append",
          "prepend",
          "appendChild",
          "replaceChildren",
          "removeChild",
          "animate",
        ]);
        const DOM_WRITE_PROPS = new Set(["classList", "style", "className"]);
        /** @type {{ read: string | null; write: string | null }[]} */
        const loopStack = [];

        /** @returns {void} */
        function enterLoop() {
          loopStack.push({ read: null, write: null });
        }

        /** @param {AstNode} node */
        function exitLoop(node) {
          const top = loopStack.pop();
          if (top?.read !== null && top?.read !== undefined && top.write !== null) {
            context.report({
              node: /** @type {never} */ (node),
              messageId: "thrash",
              data: { read: top.read, write: top.write },
            });
          }
        }

        /** @param {string} name */
        function recordRead(name) {
          const top = loopStack.at(-1);
          if (top?.read === null) top.read = name;
        }

        /** @param {string} name */
        function recordWrite(name) {
          const top = loopStack.at(-1);
          if (top?.write === null) top.write = name;
        }

        return {
          ForStatement: enterLoop,
          "ForStatement:exit": exitLoop,
          ForOfStatement: enterLoop,
          "ForOfStatement:exit": exitLoop,
          ForInStatement: enterLoop,
          "ForInStatement:exit": exitLoop,
          WhileStatement: enterLoop,
          "WhileStatement:exit": exitLoop,
          DoWhileStatement: enterLoop,
          "DoWhileStatement:exit": exitLoop,
          /** @param {AstNode} node */
          CallExpression(node) {
            if (loopStack.length === 0) return;
            if (
              node.callee?.type === "Identifier" &&
              LAYOUT_READ_CALLS.has(node.callee.name ?? "")
            ) {
              recordRead(node.callee.name ?? "getComputedStyle");
              return;
            }
            if (node.callee?.type !== "MemberExpression") return;
            const prop = getMemberPropertyName(node.callee);
            if (prop === null) return;
            if (LAYOUT_READ_CALLS.has(prop)) recordRead(prop);
            else if (DOM_WRITE_CALLS.has(prop)) recordWrite(prop);
          },
          /** @param {AstNode} node */
          MemberExpression(node) {
            if (loopStack.length === 0) return;
            const prop = getMemberPropertyName(node);
            if (prop === null) return;
            if (LAYOUT_READ_PROPS.has(prop)) recordRead(prop);
            else if (DOM_WRITE_PROPS.has(prop)) recordWrite(prop);
          },
        };
      },
    },
  },
};

export default defineConfig(
  {
    ignores: [
      "dist",
      "node_modules",
      "src/generated/**",
      "src/vendor/forge-events/types.ts",
      "src/**/*.module.css.d.ts",
      "scripts/**/*.mjs",
      "stylelint.config.mjs",
    ],
  },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    plugins: {
      "forge-time": forgeTimePlugin,
      "forge-api": forgeApiPlugin,
      "forge-runtime": forgeRuntimePlugin,
    },
    languageOptions: {
      globals: globals.browser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: new URL(".", import.meta.url).pathname,
      },
    },
    rules: {
      eqeqeq: ["error", "always"],
      "no-console": ["error", { allow: ["warn", "error"] }],
      "prefer-const": "error",
      "@typescript-eslint/explicit-function-return-type": "error",
      "@typescript-eslint/explicit-module-boundary-types": "error",
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/consistent-type-exports": "error",
      "@typescript-eslint/no-import-type-side-effects": "error",
      "@typescript-eslint/no-unsafe-type-assertion": "error",
      "@typescript-eslint/switch-exhaustiveness-check": [
        "error",
        { considerDefaultExhaustiveForUnions: false, requireDefaultForNonUnion: true },
      ],
      "@typescript-eslint/strict-boolean-expressions": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/prefer-readonly": "error",
      "forge-time/use-blessed-time-api": "error",
    },
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/**/*.test.{ts,tsx}"],
    rules: {
      "forge-api/no-unchecked-response-json": "error",
      "forge-runtime/no-raw-set-interval": "error",
      "forge-runtime/require-fetch-signal": "error",
      "forge-runtime/no-raw-waapi-animate": "error",
      "forge-runtime/no-layout-thrash-in-loop": "error",
      complexity: ["error", 15],
      "max-lines": ["error", { max: 400, skipBlankLines: true, skipComments: true }],
      "max-lines-per-function": ["error", { max: 80, skipBlankLines: true, skipComments: true }],
      "max-params": ["error", 4],
      "max-depth": ["error", 3],
      "no-restricted-properties": [
        "error",
        { property: "innerHTML", message: "Use DOM builders instead of innerHTML." },
        { property: "outerHTML", message: "Use DOM builders instead of outerHTML." },
        {
          property: "insertAdjacentHTML",
          message: "Use DOM builders instead of insertAdjacentHTML.",
        },
        { object: "document", property: "write", message: "Avoid document.write." },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.property.name=/^querySelector(All)?$/][typeArguments]",
          message:
            "Use runtime-checked qs()/qsa() helpers from src/git-ops-dom.ts instead of unchecked generic querySelector<T>().",
        },
      ],
    },
  },
  {
    files: ["src/api.ts", "src/api-validate.ts", "src/artifacts.ts", "src/vendor/**/*.ts"],
    rules: {
      "forge-api/no-unchecked-response-json": "off",
    },
  },
  {
    files: ["src/async-runtime.ts", "src/git-ops-poller.ts"],
    rules: {
      "forge-runtime/no-raw-set-interval": "off",
    },
  },
  {
    files: ["src/async-runtime.ts", "src/vendor/**/*.ts"],
    rules: {
      "forge-runtime/require-fetch-signal": "off",
    },
  },
  {
    files: ["src/git-ops-job-motion.ts"],
    rules: {
      "forge-runtime/no-raw-waapi-animate": "off",
    },
  },
  {
    files: ["**/*.js"],
    rules: {
      "@typescript-eslint/explicit-function-return-type": "off",
      "@typescript-eslint/explicit-module-boundary-types": "off",
    },
  },
  {
    files: ["src/time.ts"],
    rules: {
      "forge-time/use-blessed-time-api": "off",
    },
  },
  // Legacy debt allowlist: pre-existing manual-guard parsers and happy-dom animate mocks.
  // All GitOps, Attestations, Tenant, and Run-Views boundary files are strictly enforced.
  {
    files: [
      "src/api.ts",
      "src/artifacts.ts",
      "src/device-chart.ts",
      "src/git-ops-job-motion.test.ts",
      "src/git-ops.test.ts",
      "src/hardware.ts",
      "src/host-telemetry.ts",
      "src/lanes.ts",
      "src/operator.ts",
      "src/vendor/forge-events/client.ts",
    ],
    rules: {
      "@typescript-eslint/no-unsafe-type-assertion": "off",
    },
  },
  // Legacy debt allowlist: pre-existing non-GitOps size/complexity hotspots.
  // All GitOps modules (src/git-ops*.ts and src/git-ops/*.ts) are strictly enforced.
  {
    files: [
      "src/api.ts",
      "src/artifacts.ts",
      "src/attestation-chart.ts",
      "src/attestation-model.ts",
      "src/attestation-stats.ts",
      "src/charts.ts",
      "src/cpu-accounting.ts",
      "src/host-telemetry.ts",
      "src/main.ts",
      "src/net-downloads.ts",
      "src/net-downloads-ui.ts",
      "src/time.ts",
      "src/run-views/artifact-transfers.ts",
      "src/run-views/diagnostics.ts",
      "src/run-views/feed.ts",
      "src/run-views/log-panel.ts",
      "src/run-views/main.ts",
      "src/run-views/memory-profiles.ts",
      "src/run-views/views.ts",
      "src/vendor/forge-events/client.ts",
    ],
    rules: {
      complexity: "off",
      "max-lines": "off",
      "max-lines-per-function": "off",
      "max-params": "off",
      "max-depth": "off",
    },
  },
  // Fixtures are literal payloads, not logic.
  {
    files: ["src/app/fixtures/**/*.ts"],
    rules: {
      "max-lines": "off",
      "max-lines-per-function": "off",
    },
  },
  // React views (src/app). Hooks rules and JSX accessibility are errors, not advice.
  {
    files: ["src/**/*.tsx"],
    extends: [reactHooks.configs.flat["recommended-latest"], jsxA11y.flatConfigs.strict],
    rules: {
      "react-hooks/exhaustive-deps": "error",
      // Job tables turn into cards on narrow screens (display: grid), which drops
      // the implicit table roles. Spelling them out keeps the table semantics.
      "jsx-a11y/no-redundant-roles": [
        "error",
        { table: ["table"], thead: ["rowgroup"], tbody: ["rowgroup"], tr: ["row"] },
      ],
      "jsx-a11y/no-interactive-element-to-noninteractive-role": ["error", { td: ["cell"] }],
    },
  },
  prettier,
);
