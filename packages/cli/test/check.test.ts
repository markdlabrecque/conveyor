// Intent: a fault of the first real run. `foundry project check` needed the copy of the repository and did not make
// it, and one made by hand passed the check, then was refused by the service. The command, git and the local executor
// are the real ones; the tracker is played.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { PROJECT, standIn, TOKEN } from "../../trackers/test/gitlab-stand-in.ts";
import { box, commitAll, git, write } from "../../trackers/test/support.ts";

const CLI = fileURLToPath(new URL("../src/foundry.ts", import.meta.url));

test("project check makes the copy it checks, updates it, and refuses one the service would refuse", async () => {
  const made = box();
  const bare = join(made.base, "pilot.git");
  git(made.base, "clone", "--quiet", "--bare", made.repo, bare);
  const hosted = await standIn(made.base);
  after(hosted.close);
  write(made.factory, {
    "factory/projects/pilot.ts": `import { project } from "@foundry/kernel";
export default project("pilot", {
  repo: "./.foundry/mirrors/pilot.git", tracker: { kind: "gitlab", repository: "${PROJECT}" }, environment: "node-24",
  gates: [{ name: "test", run: "test -f package.json" }], workflow: "ticket-to-merge-request",
});
`,
  });
  commitAll(made.factory, "chore: move the pilot");
  const check = (token: string) => new Promise<{ code: number; out: string }>((resolve) => {
    const env = { ...process.env, FOUNDRY_GITLAB_URL: hosted.options.server, FOUNDRY_GITLAB_TOKEN: token, FOUNDRY_HOME: "", NODE_TEST_CONTEXT: "" };
    execFile(process.execPath, [CLI, "project", "check", "pilot", "--factory", made.factory, "--data", made.data, "--executor", "local"], { env },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, out: stdout + stderr }));
  });
  const mirror = join(made.factory, ".foundry/mirrors/pilot.git");

  const blind = await check("");
  assert.equal(blind.code, 1);
  assert.match(blind.out, /there is no copy of team\/sub\/pilot yet, and FOUNDRY_GITLAB_TOKEN is not set/);

  const first = await check(TOKEN);
  assert.equal(first.code, 0, first.out);
  assert.equal(git(mirror, "rev-parse", "main"), git(bare, "rev-parse", "main"));

  write(made.repo, { "NOTES.md": "More.\n" });
  const newer = commitAll(made.repo, "docs: add notes");
  git(made.repo, "push", "--quiet", bare, "HEAD:main");
  const second = await check(TOKEN);
  assert.match(second.out, new RegExp(`project pilot at ${newer.slice(0, 12)}`));

  git(mirror, "config", "--unset", "foundry.mirror");
  for (const token of [TOKEN, ""]) {
    const foreign = await check(token);
    assert.equal(foreign.code, 1);
    assert.match(foreign.out, /pilot\.git is not Foundry's copy of team\/sub\/pilot\. Move it away: Foundry makes its own there/);
  }
});
