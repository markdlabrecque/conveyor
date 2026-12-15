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
