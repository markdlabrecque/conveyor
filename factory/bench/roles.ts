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
  trials: 3,
  // A role switches only if no start (and, for the whole-run rounds, no case) passes fewer trials than on the baseline and,
  // for the reviewer, the labelled set is fully reviewed and no fault the baseline caught is missed, and it costs less.
  margin: { passes: "no-fewer", faults: "none-missed" },
  verdictRoles: ["checker", "judge", "reviser", "reviewer"],
  faultSetRole: "reviewer",
  capUsd: 250,
};

export default suite;
