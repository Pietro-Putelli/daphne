// Mutation testing for the high-stakes modules; see the mutation-testing skill
// (.agents/skills/mutation-testing). Run with `bun run mutation`, usually with
// `--mutate <file>` and a `--commandRunner.command` naming the tests that
// exercise it.

/** @type {import("@stryker-mutator/api/core").PartialStrykerOptions} */
const config = {
  // Stryker has no Bun runner: the command runner calls `bun test`. It can't
  // analyse coverage, so every mutant runs the whole command, and any non-zero
  // exit kills a mutant, a service that is down included.
  testRunner: "command",
  commandRunner: { command: "bun test" },
  coverageAnalysis: "off",

  // Where a wrong value costs a user or leaks data. Add a module for that
  // reason, not to raise a score.
  mutate: [
    "src/server/retrieval/search-request.ts",
    "src/server/retrieval/browse-request.ts",
    "src/app/api/search/route.ts",
    "src/server/http.ts",
    "src/server/documents/splitter.ts",
  ],

  // The sandbox copy fails on the `.claude/skills` symlink (ENOTSUP).
  ignorePatterns: [".claude", ".agents", ".next", "reports", "infra"],

  reporters: ["clear-text", "json", "progress"],
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
  concurrency: 4,
};

export default config;
