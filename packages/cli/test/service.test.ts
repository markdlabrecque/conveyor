// Intent: piece 6 of Foundry's second plan - the unit restarts on failure, starts
// at boot where lingering is on, needs no administrator rights, and holds no token:
// it names credential files and nothing else.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CREDENTIALS, presentCredentials, unitText, word } from "../src/service.ts";

const options = {
  name: "foundry-test", node: "/usr/bin/node", cli: "/opt/foundry/packages/cli/src/foundry.ts", factory: "/srv/my factory", data: "/srv/data",
  executor: "docker" as const, stopSeconds: 60, path: "/usr/bin:/bin", credentials: { "github-token": "/home/sam/.config/foundry/credentials/github-token.cred" },
};

test("the unit restarts on failure, starts with the user's manager, and loads encrypted credentials by file", () => {
  const text = unitText(options);
  assert.match(text, /^Restart=on-failure$/m);
  assert.match(text, /^WantedBy=default\.target$/m);
  assert.match(text, /^LoadCredentialEncrypted=github-token:\/home\/sam\/\.config\/foundry\/credentials\/github-token\.cred$/m);
  assert.match(text, /^TimeoutStopSec=90$/m, "systemd waits for the stop limit plus the teardown before it kills");
  assert.doesNotMatch(text, /^(User|Group)=|^AmbientCapabilities/m, "a user unit needs no administrator rights");
  const environment = text.split("\n").filter((line) => line.startsWith("Environment="));
  assert.deepEqual(environment, ["Environment=PATH=/usr/bin:/bin"], "no credential is set in the unit's environment");
});

test("a path with a space, a dollar or a percent is quoted for systemd", () => {
  assert.equal(word("/srv/my factory"), '"/srv/my factory"');
  assert.equal(word("/srv/a$b%c"), '"/srv/a$$b%%c"');
  assert.equal(word("/srv/plain-path_1"), "/srv/plain-path_1");
  assert.throws(() => word("a\nExecStartPre=rm -rf /"), /line break/);
  assert.match(unitText(options), /--factory "\/srv\/my factory"/);
});

test("only the named credentials are read", () => {
  assert.deepEqual(Object.keys(CREDENTIALS), ["github-token", "github-app-id", "github-app-key", "gitlab-token", "mcp-token", "claude-oauth-token", "anthropic-api-key"]);
  assert.deepEqual(presentCredentials("/nonexistent-folder"), {});
});

// Intent: piece 4 of Foundry's third plan - the data folder is outside any checkout,
// install refuses one inside a git worktree, and moves an existing .foundry when asked.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoPath } from "@foundry/kernel";
import { dataDirectory, install, moveExisting, worktreeAround } from "../src/service.ts";

test("the data folder is under XDG_DATA_HOME, or ~/.local/share", () => {
  const before = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = "/srv/share";
  assert.equal(dataDirectory("foundry"), "/srv/share/foundry/foundry");
  delete process.env.XDG_DATA_HOME;
  assert.match(dataDirectory("scratch"), /\/\.local\/share\/foundry\/scratch$/);
  if (before) process.env.XDG_DATA_HOME = before;
});

test("a project path under ./.foundry/mirrors/ lives in the data folder, any other is the factory's", () => {
  assert.equal(repoPath("/src/foundry", "/home/sam/.local/share/foundry/foundry", "./.foundry/mirrors/seymour.git"), "/home/sam/.local/share/foundry/foundry/mirrors/seymour.git");
  assert.equal(repoPath("/src/foundry", "/data", ".foundry/example/sample-app"), "/src/foundry/.foundry/example/sample-app", "only the mirrors move");
  assert.equal(repoPath("/src/foundry", "/data", "../repos/app"), "/src/repos/app");
  assert.equal(repoPath("/src/foundry", "/src/foundry/.foundry", "./.foundry/mirrors/a.git"), "/src/foundry/.foundry/mirrors/a.git");
});

test("install refuses a data folder inside a git worktree before it changes anything", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "foundry-wt-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: checkout });
    const data = join(checkout, ".foundry");
    assert.equal(await worktreeAround(data), checkout);
    const flags = { name: "foundry-test-never", data, executor: "local" as const, credentials: join(checkout, "c"), stopSeconds: 3, start: false, retention: [] };
    await assert.rejects(install(flags, { source: checkout, force: false, moveExisting: false }), /inside the git worktree .*lost with it/);
    assert.equal(existsSync(join(data, "versions")), false);
    assert.equal(await worktreeAround(join(tmpdir(), "foundry-wt-none", "x")), null);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("an existing .foundry moves to the data folder, and never over a journal", () => {
  const base = mkdtempSync(join(tmpdir(), "foundry-move-"));
  try {
    mkdirSync(join(base, "old", ".foundry"), { recursive: true });
    writeFileSync(join(base, "old", ".foundry", "journal.sqlite"), "journal");
    const data = join(base, "share", "foundry");
    moveExisting(join(base, "old", ".foundry"), data);
    assert.equal(readFileSync(join(data, "journal.sqlite"), "utf8"), "journal");
    assert.equal(existsSync(join(base, "old", ".foundry")), false);
    mkdirSync(join(base, "again"));
    assert.throws(() => moveExisting(join(base, "again"), data), /already holds a journal/);
    assert.throws(() => moveExisting(join(base, "none"), join(base, "fresh")), /no .* to move/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
