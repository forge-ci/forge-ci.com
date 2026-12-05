/** @type {import("stylelint").Config} */
export default {
  extends: ["stylelint-config-standard"],
  plugins: ["stylelint-declaration-strict-value"],
  rules: {
    "no-duplicate-selectors": true,
    "declaration-no-important": true,
    "selector-max-id": 0,
    "selector-max-specificity": "0,4,1",
    "color-no-hex": true,
    "color-named": "never",
    "function-disallowed-list": ["rgb", "rgba", "hsl", "hsla"],
    "scale-unlimited/declaration-strict-value": [
      ["/color$/", "fill", "stroke"],
      {
        ignoreValues: ["inherit", "currentColor", "currentcolor", "transparent", "none"],
        ignoreFunctions: true,
      },
    ],
    // Allow CSS Modules :global(...) pseudo-class and camelCase/kebab-case class names.
    "selector-pseudo-class-no-unknown": [true, { ignorePseudoClasses: ["global", "local"] }],
    "selector-class-pattern": null,
    "custom-property-pattern": null,
    "keyframes-name-pattern": null,
    "no-descending-specificity": null,
    "media-feature-range-notation": null,
    "alpha-value-notation": null,
    "color-function-notation": null,
    "color-function-alias-notation": null,
    "import-notation": null,
    // Tailwind v4 directives (src/app/styles/tailwind.css).
    "at-rule-no-unknown": [
      true,
      { ignoreAtRules: ["theme", "source", "utility", "custom-variant", "variant", "apply"] },
    ],
  },
  overrides: [
    {
      files: ["src/styles/tokens.css"],
      rules: {
        "color-no-hex": null,
        "function-disallowed-list": null,
        "scale-unlimited/declaration-strict-value": null,
      },
    },
  ],
};
