import { command, gate, loop, projectGates, workflow } from "@conveyor/kernel";

export default workflow("fix-and-test", {
  title: "Fix and test",
  steps: {
    setup: command("node --version", { timeout: "1m" }),
    baseline: gate(projectGates, { record: "baseline", timeout: "2m" }),
    implement: command("sh ../../../change.sh", { timeout: "1m" }),
    verify: gate(projectGates, { timeout: "2m" }),
    repair: command("sh ../../../repair.sh", { timeout: "1m" }),
  },
  flow: ["setup", "baseline", "implement", loop("verify", { onFail: "repair", max: 2 })],
});
