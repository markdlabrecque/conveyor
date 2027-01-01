// What the rename does not change the plain way. Every entry must match something, so that a list that has
// fallen behind the tree stops the script instead of passing quietly.

/** Paths left as they are: records of what happened, which a new name would falsify. */
export const UNTOUCHED = [
  // The recorded bench cases replay real past tickets against pinned commits.
  /^factory\/bench\/[^/]+\//,
  // Recorded runs, reviews and a ticket.
  /^packages\/ask\/test\/recordings\//,
  /^packages\/trackers\/test\/fixtures\/reviews\//,
  /^packages\/trackers\/test\/fixtures\/ticket-301\.json$/,
  // This script names both products on purpose.
  /^scripts\/rename\//,
];

/** Text kept letter for letter wherever it is. */
export const KEPT = [
  // What a test says its intent was.
  "renaming Foundry to Conveyor",
  "rename of Foundry to Conveyor",
  "rename to Conveyor",
  // The author of every bench case's repository, which is part of the case's pinned commit.
  '"Foundry bench"',
  // Where a setting or a saved choice is there under both names, the new one wins: these already say so.
  "env[`CONVEYOR_${name}`] || env[`FOUNDRY_${name}`]",
  "/** `CONVEYOR_name`, or `FOUNDRY_name`. */",
  'localStorage.getItem("conveyor-theme") ?? localStorage.getItem("foundry-theme")',
  // Comments: the old command word beside the new one. Swapping the product names would drop the old word.
  "(?:foundry|convey)",
  // A repository of its own, which is not renamed.
  "foundry-pilot",
  // A past ticket's id.
  "(FND-19)",
];

/** Text kept in one file only. */
export const KEPT_IN = {
  // The program file of a version from before the rename.
  "packages/cli/src/service.ts": ['["conveyor.ts", "convey.ts"]', '"src", "foundry.ts")'],
  // The test installs a version from before the rename and then one after it.
  "packages/cli/test/renamed.test.ts": ['"packages/cli/src/foundry.ts"', '"packages/cli/src/convey.ts"'],
};

/**
 * Changes the plain rename gets wrong or cannot make, as [the text it leaves, what it must say]. Written in the
 * new names, and applied after the swap.
 */
export const REWRITES = {
  "packages/kernel/src/names.ts": [
    ["// Conveyor is being renamed to Foundry.",
      "// Conveyor was called Foundry."],
    ["// written under the old one, so that",
      "// written under the new one, so that"],
    ["once only that one exists.",
      "where only that one exists."],
    ["  const old = join(parent, `${dot}conveyor`);\n  const renamed = join(parent, `${dot}foundry`);\n  return !existsSync(old) && existsSync(renamed) ? renamed : old;",
      "  const named = join(parent, `${dot}conveyor`);\n  const old = join(parent, `${dot}foundry`);\n  return !existsSync(named) && existsSync(old) ? old : named;"],
  ],
  "packages/web/page/scroll.js": [
    ["// The key under the product's other name: read first, and removed on a save so that it cannot go stale.\nconst RENAMED =",
      "// The key from before the rename: read when there is no other, and removed on a save so that it cannot go stale.\nconst OLD ="],
    ["storage.removeItem(RENAMED);",
      "storage.removeItem(OLD);"],
    ["storage.getItem(RENAMED) ?? storage.getItem(KEY)",
      "storage.getItem(KEY) ?? storage.getItem(OLD)"],
  ],
  "packages/web/page/theme.js": [
    ["// Either product name's key: a version under the new name leaves its choice under it, and a rollback reads it here.",
      "// Either product name's key: a choice made before the rename is still under the old one."],
  ],
  "desktop/ui/theme.js": [
    ["// Either product name's key: a version under the new name leaves its choice under it, and a rollback reads it here.",
      "// Either product name's key: a choice made before the rename is still under the old one."],
  ],
  "packages/kernel/test/browse.test.ts": [
    ["settings stored under the new name are read as the old ones are.",
      "a setting stored under the old name is still read."],
    ["the setting under the product's new name leaves",
      "the setting under the product's old name leaves"],
  ],
  "packages/bench/test/renamed.test.ts": [
    ["new ones are still written under Conveyor.",
      "new ones are written under Conveyor."],
  ],
  "packages/kernel/test/renamed.test.ts": [
    ["\"Conveyor's code accepts the name Foundry beside\n// Conveyor everywhere a name is stored or read outside the code, while it still writes the old name\": both package",
      "the old name, Foundry, is still accepted everywhere\n// a name is stored or read outside the code, and Conveyor is what is written: both package"],
  ],
  "packages/sandbox/test/renamed.test.ts": [
    ["\"Conveyor's code accepts the name Foundry beside\n// Conveyor everywhere a name is stored or read outside the code\", for",
      "the old name, Foundry, is still accepted everywhere\n// a name is stored or read outside the code, for"],
  ],
  "packages/trackers/test/renamed.test.ts": [
    ["t.say(\"alice\", `/foundry approve ${plan}`);\n      await run.tick();\n      assert.equal((await run.runs())[0]!.state, \"waiting\");",
      "t.say(\"alice\", `/conveyor approve ${plan}`);\n      await run.tick();\n      assert.equal((await run.runs())[0]!.state, \"waiting\");"],
    ["[\"foundry:no-plan-review\", \"conveyor:review\"]",
      "[\"conveyor:review\", \"foundry:no-plan-review\"]"],
    ["\"Conveyor's code accepts the name Foundry beside\n// Conveyor everywhere a name is stored or read outside the code, while it still writes the old name\", with \"a run in",
      "the old name, Foundry, is still accepted everywhere\n// a name is stored or read outside the code, and Conveyor is what is written, with \"a run in"],
    ["What a version under the new name leaves on a ticket",
      "What a version from before the rename leaves on a ticket"],
    ["and the new name's commits are not a person's",
      "and the old name's commits are not a person's"],
    ["a project copy marked under the new name is still",
      "a project copy marked under the old name is still"],
  ],
  "packages/web/test/renamed.test.ts": [
    ["shown({ \"conveyor-theme\": \"dark\", \"foundry-theme\": \"light\" })",
      "shown({ \"foundry-theme\": \"dark\", \"conveyor-theme\": \"light\" })"],
    ["a save leaves no newer one behind to outrank it",
      "a save leaves only the one it writes"],
    ["\"Conveyor's code accepts the name Foundry beside\n// Conveyor everywhere a name is stored or read outside the code, while it still writes the old name\", for what the",
      "the old name, Foundry, is still accepted everywhere\n// a name is stored or read outside the code, and Conveyor is what is written, for what the"],
  ],
  "packages/cli/test/renamed.test.ts": [
    ["{ FOUNDRY_EXECUTOR: \"neither\" }",
      "{ CONVEYOR_EXECUTOR: \"\", FOUNDRY_EXECUTOR: \"neither\" }"],
    ["FOUNDRY_ variables are honoured, and outrank CONVEYOR_ ones",
      "the old FOUNDRY_ variables are still honoured, and CONVEYOR_ ones outrank them"],
    ["assert.match(refused.err, /--executor takes docker or local, not \"neither\"/);",
      "assert.match(refused.err, /--executor takes docker or local, not \"neither\"/);\n  const both = box.cli([\"run\", \"--project\", \"greeter\", \"--ticket\", box.ticket(\"T-2\")], { CONVEYOR_EXECUTOR: \"neither\", FOUNDRY_EXECUTOR: \"local\" });\n  assert.match(both.err, /--executor takes docker or local, not \"neither\"/, \"set under both names, the new one's value wins\");"],
  ],
  "factory/bench/fixtures/environments/fleet.Dockerfile": [
    ["> /opt/conveyor/nextest.toml",
      "> /opt/conveyor/nextest.toml\n# The recorded bench cases' commands read the settings by the path they had before the rename.\nRUN ln -s conveyor /opt/foundry"],
  ],
  "factory/bench/fixtures/environments/seymour.Dockerfile": [
    ["> /opt/conveyor/nextest.toml",
      "> /opt/conveyor/nextest.toml\n# The recorded bench cases' commands read the settings by the path they had before the rename.\nRUN ln -s conveyor /opt/foundry"],
  ],
  "packages/bench/test/real.test.ts": [
    ["new Set([\"conveyor\", \"fleet\", \"seymour\", \"registry\"])",
      "new Set([\"foundry\", \"fleet\", \"seymour\", \"registry\"])"],
  ],
  "packages/bench/test/roles.test.ts": [
    ["\"conveyor/bn-18-add-a-cart-total\"",
      "\"foundry/bn-18-add-a-cart-total\""],
  ],
  // An MCP server is named after the product; the command rules read its "--" as the command line's.
  "README.md": [
    ["claude mcp add convey --", "claude mcp add conveyor --"],
  ],
};
