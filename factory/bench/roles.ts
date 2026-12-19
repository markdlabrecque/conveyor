// The role benchmark, replayed by `foundry bench roles`. Edit a round, the margin or the cap here and run it again.
import type { RoleSuite } from "@foundry/bench";

const suite: RoleSuite = {
  baseline: "claude-opus-5-5",
  swapTo: "claude-sonnet-5-5",
  rounds: [
    { roles: ["implementer", "fixer"] },
    { roles: ["mender"] },
    { roles: ["planner", "replanner", "refiner"] },
    { roles: ["checker", "judge", "reviser", "reviewer"] },
  ],
  // "both" keeps the four rounds of whole-run swaps beside the one-role scores; "replace" swaps them for one whole-run
  // check of the switched mix against all-Opus; "harness-only" runs neither.
  wholeRun: "both",
  trials: 3,
  // A swap switches only if no case passes fewer trials than on the baseline and, for the reviewer, no labelled fault
  // the baseline caught is missed (a fault kind it misses outright keeps the baseline model), and it costs less.
  margin: { passes: "no-fewer", faults: "none-missed" },
  verdictRoles: ["checker", "judge", "reviser", "reviewer"],
  faultSetRole: "reviewer",
  capUsd: 250,
};

export default suite;
