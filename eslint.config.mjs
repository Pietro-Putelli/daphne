import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTypescript,
  {
    rules: {
      // No `as` casts (see .agents/skills/typescript-best-practices): narrow
      // with a verifying type guard instead. `as const` stays allowed.
      "@typescript-eslint/consistent-type-assertions": [
        "error",
        { assertionStyle: "never" },
      ],
    },
  },
  globalIgnores([".next/**", "next-env.d.ts"]),
]);
