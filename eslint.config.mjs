// @ts-check
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules/**", "dist/**"] },
  js.configs.recommended,
  {
    // Type-aware rules for the shipped TypeScript (server, shared, client);
    // projectService reuses tsconfig.json.
    files: [
      "index.server.ts",
      "index.client.tsx",
      "client/**/*.{ts,tsx}",
      "server/**/*.ts",
      "shared/**/*.ts",
    ],
    extends: tseslint.configs.recommendedTypeChecked,
    languageOptions: {
      ecmaVersion: 2024,
      globals: { ...globals.node },
      parserOptions: { projectService: true },
    },
    rules: {
      // `_`-prefixed parameters are deliberate: the Paseo hook APIs shape
      // arguments the body does not read.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      // No `any` anywhere: the one runtime-boundary cast into Paseo's
      // `PluginTimelineData` is a single, commented site in
      // server/row-payload.ts (`toTimelineData`), guarded by the wire
      // schema and the offline suite.
    },
  },
  {
    // Paseo lifecycle hooks are typed as returning `Promise<...>`, so hook
    // handlers must be `async` even when their body has no `await`.
    files: ["index.server.ts"],
    rules: {
      "@typescript-eslint/require-await": "off",
    },
  },
  {
    // Plain-JS config/test files: syntax only, no type info.
    files: ["test/**/*.mjs", "eslint.config.mjs", "commitlint.config.js"],
    extends: tseslint.configs.recommended,
  },
);
