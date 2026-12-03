// @ts-check
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import prettier from "eslint-config-prettier";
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

export default defineConfig(
  { ignores: ["dist", "node_modules", "src/vendor/forge-events/types.ts"] },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    plugins: {
      "forge-time": forgeTimePlugin,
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
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/strict-boolean-expressions": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/prefer-readonly": "error",
      "forge-time/use-blessed-time-api": "error",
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
  prettier,
);
