// Intent: CNV-35. One module decides how Conveyor signs in for a project. A table of credentials against projects
// says which tracker each gets; with the GitHub App alone, unfinished runs are not left for another process (bug 1)
// and `project check` reads the merged bases (bug 2). Credentials are made here at test time, never kept as fixtures.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { before, test } from "node:test";
import type { Project } from "@conveyor/kernel";
import { GitHubApp, GitLabTickets, INTAKE_LABEL } from "@conveyor/trackers";
import { APP, REPO, standIn } from "../../trackers/test/github-stand-in.ts";
import { standIn as gitlabStandIn, TOKEN } from "../../trackers/test/gitlab-stand-in.ts";
import { box } from "../../trackers/test/support.ts";
import { leftForAnother, mergedBasesReader, signIn, type Credentials } from "../src/sign-in.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const keys = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const githubToken = `t${randomBytes(16).toString("hex")}`;
const gitlabSecret = `t${randomBytes(16).toString("hex")}`;
const githubApp = new GitHubApp({ appId: String(APP.id), privateKey: keys.privateKey });
const gitlabServer = "http://127.0.0.1:9";

const project = (tracker?: Project["tracker"]): Project => ({
  type: "project", id: "pilot", repo: "./pilot.git", environment: "node-24", gates: [], workflow: "w", ...(tracker && { tracker }),
});
const projects = {
  github: project({ kind: "github", repository: "octo/pilot" }),
  gitlab: project({ kind: "gitlab", repository: "team/pilot", label: "go" }),
  local: project({ kind: "local", path: "./forge.git" }),
  none: project(),
};

const gitlabToken = () => gitlabSecret;
const credentials: Record<string, Credentials> = {
  nothing: { gitlabServer },
  "github token": { githubToken, gitlabServer },
  "github app": { githubApp, gitlabServer },
  "app and token": { githubApp, githubToken, gitlabServer },
  "gitlab token": { gitlabToken, gitlabServer },
  everything: { githubApp, githubToken, gitlabToken, gitlabServer },
};

const NO_GITHUB = "CONVEYOR_GITHUB_TOKEN or a GitHub App is not set";
const NO_GITLAB = "CONVEYOR_GITLAB_TOKEN is not set";
const LOCAL = "its tracker is local";
const NONE = "it has no GitHub or GitLab tracker";
/** Per credentials: the sign-in of the github, gitlab, local and trackerless projects, or the reason there is none. */
const table: Record<string, [string, string, string, string]> = {
  nothing: [NO_GITHUB, NO_GITLAB, LOCAL, NONE],
  "github token": ["github-token", NO_GITLAB, LOCAL, NONE],
  "github app": ["github-app", NO_GITLAB, LOCAL, NONE],
  "app and token": ["github-app", NO_GITLAB, LOCAL, NONE],
  "gitlab token": [NO_GITHUB, "gitlab-token", LOCAL, NONE],
  everything: ["github-app", "gitlab-token", LOCAL, NONE],
};
const SIGN_INS = ["github-app", "github-token", "gitlab-token"];

test("each credentials give each project the tracker of the table, or its reason", () => {
  for (const [who, row] of Object.entries(table)) {
    Object.values(projects).forEach((p, i) => {
      const access = signIn(p, credentials[who]!);
      const expected = row[i]!;
      const cell = `${who} × ${Object.keys(projects)[i]}`;
      if (SIGN_INS.includes(expected)) {
        assert.equal(access.tracker?.signIn, expected, cell);
        assert.equal(access.reason, null, cell);
        assert.equal(access.tracker!.kind, access.hosted, cell);
      } else {
        assert.equal(access.tracker, null, cell);
        assert.equal(access.reason, expected, cell);
      }
    });
  }
  assert.equal(signIn(projects.gitlab, credentials.everything!).label, "go");
  assert.equal(signIn(projects.github, credentials.everything!).label, INTAKE_LABEL);
  assert.equal(signIn(projects.github, credentials.nothing!).missing, "CONVEYOR_GITHUB_TOKEN");
  assert.equal(signIn(projects.gitlab, credentials.nothing!).missing, "CONVEYOR_GITLAB_TOKEN");
});

test("a run is left for another process only when its hosted tracker cannot be signed in to (bug 1: the App alone signs in)", () => {
  for (const [who, row] of Object.entries(table)) {
    Object.values(projects).forEach((p, i) => {
      const hosted = i < 2;
      assert.equal(leftForAnother(signIn(p, credentials[who]!)), hosted && !SIGN_INS.includes(row[i]!), `${who} × ${Object.keys(projects)[i]}`);
    });
  }
  assert.equal(leftForAnother(signIn(projects.github, credentials["github app"]!)), false);
});

test("every signed-in project has a reader of merged bases; the others say why not (bug 2: the App alone reads them)", () => {
  for (const [who, row] of Object.entries(table)) {
    Object.values(projects).forEach((p, i) => {
      const access = signIn(p, credentials[who]!);
      const reader = mergedBasesReader(access);
      const cell = `${who} × ${Object.keys(projects)[i]}`;
      if (SIGN_INS.includes(row[i]!)) {
        assert.equal(typeof access.tracker!.forge().recentMergedBases, "function", cell);
        assert.ok("read" in reader, cell);
      } else assert.deepEqual(reader, { skipped: row[i] }, cell);
    });
  }
  assert.ok("read" in mergedBasesReader(signIn(projects.github, credentials["github app"]!)));
});

test("no reason and no access result holds a token or the private key", () => {
  const secrets = [githubToken, gitlabSecret, keys.privateKey, keys.privateKey.split("\n")[1]!];
  for (const who of Object.keys(table)) {
    for (const p of Object.values(projects)) {
      const access = signIn(p, credentials[who]!);
      const text = `${access.reason ?? ""} ${JSON.stringify(access)}`;
      for (const secret of secrets) assert.ok(!text.includes(secret), `${who}: a credential is in the access result`);
    }
  }
});

test("signed in as the App alone, the tracker reads the merged bases from the played GitHub", async (t) => {
  const made = box();
  const github = await standIn(made.base, { publicKey: keys.publicKey, tokenLifeMs: 60_000, installedOn: [REPO] });
  t.after(github.close);
  const pull = (number: number, base: string, merged: boolean) =>
    github.pulls.push({ number, title: `t${number}`, body: "", head: `h${number}`, base, state: "closed", merged, comments: [], threads: [] });
  pull(1, "main", true);
  pull(2, "develop", false);
  pull(3, "develop", true);
  const app = new GitHubApp({ appId: String(APP.id), privateKey: keys.privateKey, api: github.options.api });
  const access = signIn(project({ kind: "github", repository: REPO }), { githubApp: app, githubApi: github.options.api, gitlabServer });
  assert.equal(access.tracker?.signIn, "github-app");
  assert.deepEqual(await access.tracker!.forge().recentMergedBases(14), ["develop", "main"]);
  const reader = mergedBasesReader(access);
  assert.ok("read" in reader);
  assert.deepEqual(await reader.read(1), ["develop"]);
});

// Intent: CNV-129. A GitLab project with a ticket repository reads and writes its tickets there, and changes its code
// repository; without the setting both are the one repository.
test("a GitLab project's tickets are in its ticket repository and its forge is its code repository", async () => {
  const gitlab = await gitlabStandIn(box().base, ["team/retainers", "sites/alpha"]);
  try {
    const credentials = { gitlabToken: () => TOKEN, gitlabServer: gitlab.options.server };
    gitlab.issue(3, "Fix the menu", "Repo: sites/alpha", ["go"], "team/retainers");
    const shared = signIn(project({ kind: "gitlab", repository: "sites/alpha", ticketRepository: "team/retainers", label: "go" }), credentials);
    assert.deepEqual([shared.repository, shared.ticketRepository, shared.tracker!.ticketRepository], ["sites/alpha", "team/retainers", "team/retainers"]);
    assert.deepEqual(await shared.tracker!.tickets().listReady("go"), ["PLT-3"]);
    await shared.tracker!.forge().recentMergedBases(1);
    assert.deepEqual(gitlab.asked.splice(0).map((p) => decodeURIComponent(p.split("/")[4]!)), ["team/retainers", "sites/alpha"]);

    const alone = signIn(project({ kind: "gitlab", repository: "sites/alpha", label: "go" }), credentials);
    assert.equal(alone.ticketRepository, "sites/alpha");
    assert.deepEqual(await alone.tracker!.tickets().listReady("go"), []);
    assert.equal((alone.tracker!.tickets() as GitLabTickets).shared, false);
    await alone.tracker!.forge().recentMergedBases(1);
    assert.deepEqual(gitlab.asked.map((p) => decodeURIComponent(p.split("/")[4]!)), ["sites/alpha", "sites/alpha"]);
  } finally {
    await gitlab.close();
  }
});
