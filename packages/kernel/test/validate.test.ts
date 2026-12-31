// Intent: the plan's validator list. "Each of these is an error: a step id used
// twice, or a reference to a step that has not run on every path to it; a loop
// without max, a step without a timeout, an agent without limits or an output
// schema; a model alias instead of a full model id; a branch that does not cover
// every value of the field it reads; a project naming a workflow, environment or
// MCP server that does not exist; an mcp step naming a tool that is not in
// factory/mcp.lock.json."
import assert from "node:assert/strict";
import { before, test } from "node:test";
import {
  branch, command, extend, human, loadDefinitions, mcpTool, stop, ticketPrefixOf, validate, workflow, workflowTitle, type Definitions, type StepDef,
} from "@conveyor/kernel";
import { commitAll, sandbox, write } from "./support.ts";

let box: ReturnType<typeof sandbox>;
let valid: Definitions;
before(async () => {
  box = sandbox();
  valid = (await loadDefinitions(box.factory)).definitions;
});

function errorsAfter(change: (d: Definitions, steps: { [id: string]: any }) => void): string {
  const definitions = structuredClone(valid);
  change(definitions, definitions.workflows["agent-change"]!.steps as { [id: string]: any });
  return validate(definitions).join("\n");
}
const flowOf = (d: Definitions) => d.workflows["agent-change"]!.flow;

test("the fixture factory is valid as it stands", () => {
  assert.deepEqual(validate(valid), []);
});

test("a workflow id must be a slug: lower-case letters and digits separated by single dashes", () => {
  for (const id of ["Agent_Change", "agent--change", "-agent", "agent-", "agent change"]) {
    assert.match(errorsAfter((d) => { d.workflows["agent-change"]!.id = id; }), /is not a slug/, id);
  }
  assert.doesNotMatch(errorsAfter((d) => { d.workflows["agent-change"]!.id = "agent-change-2"; }), /is not a slug/);
});

test("a workflow title, when given, is a non-empty text", () => {
  for (const title of ["", "  ", 3]) {
    assert.match(errorsAfter((d) => { (d.workflows["agent-change"] as { title?: unknown }).title = title; }), /title must be a non-empty text/);
  }
  assert.equal(valid.workflows["fix-and-test"]!.title, "Fix and test");
  assert.equal(workflowTitle(valid.workflows["fix-and-test"]!), "Fix and test");
});

test("a workflow without a title loads, validates and is named by its slug", async () => {
  // docs-change is built with extend and given no title.
  assert.equal(valid.workflows["docs-change"]!.title, undefined);
  assert.equal(workflowTitle(valid.workflows["docs-change"]!), "docs-change");
  const own = sandbox();
  write(own.factory, {
    "factory/workflows/old-one.ts": `import { command } from "@conveyor/kernel";\nexport default { type: "workflow", id: "old-one", steps: { a: command("true", { timeout: "1s" }) }, flow: ["a"] };\n`,
  });
  commitAll(own.factory, "feat: a workflow written before titles");
  const definitions = (await loadDefinitions(own.factory)).definitions;
  assert.deepEqual(validate(definitions), []);
  assert.equal(workflowTitle(definitions.workflows["old-one"]!), "old-one");
});

test("workflow() keeps its title, and extend sets one only when given", () => {
  const base = workflow("x", { title: "X", steps: { a: command("true", { timeout: "1s" }) }, flow: ["a"] });
  assert.equal(base.title, "X");
  assert.equal(extend("y", base, {}).title, undefined);
  assert.equal(workflowTitle(extend("y", base, {})), "y");
  assert.equal(extend("z", base, { title: "Zed" }).title, "Zed");
});

test("a step id used twice is refused", () => {
  assert.match(errorsAfter((d) => flowOf(d).push("plan")), /step id "plan" is used twice/);
});

test("a reference to a step that has not run on every path is refused", () => {
  // "fix" runs only when verify fails, so nothing after the loop may read it.
  assert.match(errorsAfter((_, steps) => { steps.review.in = ["fix"]; }), /"fix", which has not run on every path/);
  // Only one arm of the branch runs "review".
  assert.match(errorsAfter((d, steps) => {
    steps.approve = human("Ship it?", { timeout: "1h" });
    steps.deliver.in = ["review"];
    d.workflows["agent-change"]!.flow = ["plan", "approve", branch("approve.choice", { approve: ["review"], reject: [] }), "deliver"];
  }), /"review", which has not run on every path/);
});

test("a step read after a branch whose other arm stops the run is accepted", () => {
  assert.equal(errorsAfter((d, steps) => {
    steps.approve = human("Ship it?", { timeout: "1h" });
    d.workflows["agent-change"]!.flow = ["approve", branch("approve.choice", { approve: ["plan"], reject: [stop("needs_person")] }), "implement"];
  }), "");
});

test("a loop without max is refused", () => {
  assert.match(errorsAfter((d) => { delete (flowOf(d)[2] as { loop: { max?: number } }).loop.max; }), /the loop on "verify" has no max/);
});

test("a step without a timeout is refused", () => {
  assert.match(errorsAfter((_, steps) => { delete steps.verify.timeout; }), /step "verify" has no timeout/);
});

test("an agent without limits or an output schema is refused", () => {
  assert.match(errorsAfter((_, steps) => { delete steps.plan.agent.limits; }), /step "plan" runs agent "planner" without limits/);
  assert.match(errorsAfter((_, steps) => { delete steps.plan.agent.limits.minutes; }), /without limits/);
  assert.match(errorsAfter((_, steps) => { delete steps.plan.out; }), /step "plan" has no output schema/);
});

test("a model alias is refused", () => {
  for (const alias of ["opus", "sonnet", "claude-opus-latest", "claude-opus"]) {
    assert.match(errorsAfter((_, steps) => { steps.plan.agent.model = alias; }), /not a full model id/, alias);
  }
  for (const id of ["claude-opus-5-5", "claude-haiku-4-5-20251001", "claude-3-5-sonnet-20241022"]) {
    assert.equal(errorsAfter((_, steps) => { steps.plan.agent.model = id; }), "", id);
  }
});

test("a branch that does not cover every value is refused", () => {
  const withBranch = (on: string, cases: { [value: string]: string[] }) => errorsAfter((d, steps) => {
    steps.approve = human("Ship it?", { timeout: "1h" });
    d.workflows["agent-change"]!.flow = ["approve", "plan", branch(on, cases)];
  });
  assert.match(withBranch("approve.choice", { approve: [] }), /does not cover "reject"/);
  // A string can hold anything, so only else covers it.
  assert.match(withBranch("plan.summary", { small: [] }), /does not cover every value/);
  assert.match(withBranch("ticket.priority", { "1": [] }), /can only read a step's result/);
});

test("a project naming a workflow, environment or MCP server that does not exist is refused", () => {
  assert.match(errorsAfter((d) => { d.projects.greeter!.workflow = "release"; }), /project "greeter": workflow "release" does not exist/);
  assert.match(errorsAfter((d) => { d.projects.greeter!.labels = { documentation: "handbook" }; }), /workflow "handbook" does not exist/);
  assert.match(errorsAfter((d) => { d.projects.greeter!.environment = "python"; }), /environment "python" does not exist/);
  assert.match(errorsAfter((_, steps) => { steps.plan.agent.mcp = ["search"]; }), /MCP server "search", which does not exist/);
});

// Intent: the sandbox's environment definitions - an image by Dockerfile or
// reference, services, and an egress allowlist of host names.
test("an environment without one image source, or with an egress entry that is no host name, is refused", () => {
  const broken = (change: object) => errorsAfter((d) => { Object.assign(d.environments["node-24"]!, change); });
  assert.match(broken({ image: undefined }), /environment "node-24": needs an image or a dockerfile/);
  assert.match(broken({ dockerfile: "tools.Dockerfile" }), /needs an image or a dockerfile, and not both/);
  assert.match(broken({ egress: ["https://registry.npmjs.org/"] }), /egress "https:\/\/registry.npmjs.org\/" is not a host name/);
  assert.match(broken({ services: [{ name: "My DB", image: "postgres:18" }] }), /each service needs a name and an image/);
  assert.match(errorsAfter((d) => { d.projects.greeter!.egress = ["*.example.com"]; }), /project "greeter": egress "\*.example.com" is not a host name/);
});

test("an mcp step naming a tool that is not in the lock file is refused", () => {
  const call = (tool: string) => errorsAfter((d, steps) => {
    d.mcp.tracker = { type: "mcp", name: "tracker", command: ["tracker-mcp"], version: "1.2.0", tools: ["get_issue", "close_issue"] };
    d.lock = { servers: { tracker: { version: "1.2.0", tools: { get_issue: { schemaHash: "9f2c" } } } } };
    steps.lookup = mcpTool("tracker", tool, { args: { id: "{{ticket.id}}" }, timeout: "30s" }) as StepDef;
    flowOf(d).unshift("lookup");
  });
  assert.equal(call("get_issue"), "");
  assert.match(call("close_issue"), /"close_issue" of "tracker", which is not in factory\/mcp.lock.json/);
});

test("a definition holding a function, or one id defined twice, is refused at load", async () => {
  const own = sandbox();
  write(own.factory, {
    "factory/workflows/bad.ts": `export default { type: "workflow", id: "bad", steps: {}, flow: [], when: () => true };\n`,
    "factory/workflows/copy.ts": `import { command, workflow } from "@conveyor/kernel";\nexport default workflow("fix-and-test", { steps: { a: command("true", { timeout: "1s" }) }, flow: ["a"] });\n`,
  });
  write(own.factory, {
    "factory/workflows/twice.ts": `import { command, extend } from "@conveyor/kernel";\nimport base from "./fix-and-test.ts";\nexport default extend("twice", base, { insert: [{ id: "setup", after: "verify", step: command("true", { timeout: "1s" }) }] });\n`,
  });
  commitAll(own.factory, "feat: broken definitions");
  const errors = validate((await loadDefinitions(own.factory)).definitions).join("\n");
  assert.match(errors, /when is not plain data \(function\)/);
  assert.match(errors, /workflow "fix-and-test" is defined twice/);
  assert.match(errors, /extend twice: step id "setup" is used twice/);
  const run = own.cli(["run", "--project", "greeter", "--ticket", own.ticket("GR-1")]);
  assert.equal(run.code, 1);
  assert.match(run.err, /definitions are not valid/);
});

// Intent: the agent step's "a prompt file rendered as a strict template (an
// unknown variable is an error)" and limits of turns and minutes.
test("a prompt that reads what its step is not given is refused", () => {
  assert.match(errorsAfter((_, steps) => { steps.plan.agent.prompt.text = "Fix {{review.blocking}}"; }), /prompt of step "plan" reads "\{\{review\.blocking\}\}", which the step is not given/);
  assert.match(errorsAfter((_, steps) => { steps.implement.agent.prompt.text = "Do {{plan.files}}"; }), /reads "plan\.files", which step "plan" does not declare/);
  assert.equal(errorsAfter((_, steps) => { steps.implement.agent.prompt.text = "{{ticket.title}}: {{plan.summary}}"; }), "");
});

test("an agent tool whose turns cannot be counted is refused", () => {
  assert.match(errorsAfter((_, steps) => { steps.plan.agent.tools = ["Read", "Task"]; }), /the tool "Task", whose turns the limit cannot count/);
  assert.match(errorsAfter((_, steps) => { steps.plan.agent.limits.turns = 1.5; }), /turn limit that is not a whole number/);
});

// Intent: a step out of turns goes on from its files a bounded number of times.
test("a continues value that is not a small count, or not on an agent step, is refused", () => {
  assert.match(errorsAfter((_, steps) => { steps.implement.continues = 6; }), /step "implement" has a continues value that is not a count of 0 to 5/);
  assert.match(errorsAfter((_, steps) => { steps.verify.continues = 1; }), /step "verify" has a continues value, which only an agent step may have/);
});

// Intent: issue approval's "later steps read plan by id" - a step that revises another
// replaces its result for later reads, so it must be another agent step with the same
// output shape; and a project's approvers are tracker logins.
test("a step that revises another needs that step, an agent with the same output", () => {
  assert.match(errorsAfter((_, steps) => { steps.review.revises = "nowhere"; }), /step "review" revises "nowhere", which is not another step/);
  assert.match(errorsAfter((_, steps) => { steps.review.revises = "plan"; }), /step "review" revises "plan", and both must be agent steps with the same output schema/);
  assert.equal(errorsAfter((_, steps) => { steps.review.revises = "review"; }).includes("revises"), true);
  assert.match(errorsAfter((d) => { d.projects["greeter"]!.approvers = ["ok-name", "bad name!"]; }), /approvers must be a list of tracker logins/);
  assert.equal(errorsAfter((d) => { d.projects["greeter"]!.approvers = ["ok-name", "Mark_L"]; }), "");
});

// Intent: FOUN-48 piece 1 - the browser step's settings are checked when definitions load: the image is named by the
// digest of the Playwright version `playwright` names, and the sign-in names where its values come from.
const GOOD_BROWSER = {
  start: "node app.js", port: 3002, ready: "/login", visible: ["app/**"], playwright: "1.59.1",
  image: `mcr.microsoft.com/playwright:v1.59.1-noble@sha256:${"ab".repeat(32)}`,
};
const withBrowser = (browser: unknown) => errorsAfter((d) => { Object.values(d.projects)[0]!.browser = browser as any; });

test("a browser setting that holds what the step needs is accepted", () => {
  assert.equal(withBrowser(GOOD_BROWSER), "");
});

test("a browser image that is not the locked version's digest is refused", () => {
  assert.match(withBrowser({ ...GOOD_BROWSER, image: "mcr.microsoft.com/playwright:v1.59.1-noble" }), /image must name the Playwright 1\.59\.1 image by its digest/);
  assert.match(withBrowser({ ...GOOD_BROWSER, image: `mcr.microsoft.com/playwright:v1.50.0-noble@sha256:${"ab".repeat(32)}` }), /image must name the Playwright 1\.59\.1 image/);
});

test("a browser setting without visible paths, or with a sign-in that has no source for its values, is refused", () => {
  assert.match(withBrowser({ ...GOOD_BROWSER, visible: [] }), /needs a list of visible paths/);
  assert.match(withBrowser({ ...GOOD_BROWSER, signIn: { at: "/login", fields: [{ selector: "#pw", env: "PASSWORD" }], submit: "button" } }), /reads env names from a file, which it does not name/);
});

// Intent: FOUN-48 piece 3 - a project with no Playwright of its own says so with a yes or no, nothing else.
test("conveyorPlaywright is a boolean", () => {
  assert.equal(withBrowser({ ...GOOD_BROWSER, conveyorPlaywright: true }), "");
  assert.match(withBrowser({ ...GOOD_BROWSER, conveyorPlaywright: "yes" }), /conveyorPlaywright is true or false/);
});

test("optionalHosts is a list of host names", () => {
  assert.equal(withBrowser({ ...GOOD_BROWSER, optionalHosts: ["fonts.bunny.net"] }), "");
  assert.match(withBrowser({ ...GOOD_BROWSER, optionalHosts: "fonts.bunny.net" }), /optionalHosts must be a list of host names/);
});

// Intent: GH-1. Ticket ids use a short form of the project's own name, set as ticketPrefix or worked out from its id,
// 2 to 5 capital letters and unique among projects; GH and GL stay for old ids.
test("a project's ticket prefix is worked out from its id unless ticketPrefix sets it", () => {
  for (const [id, prefix] of [["fleet", "FLT"], ["conveyor", "CNV"], ["seymour", "SYM"], ["client-registry", "CR"], ["registry", "RGS"]]) {
    assert.equal(ticketPrefixOf({ id: id! }), prefix, id);
  }
  assert.equal(ticketPrefixOf({ id: "fleet", ticketPrefix: "FLE" }), "FLE");
});

test("a malformed, legacy or shared ticket prefix is refused", () => {
  assert.match(errorsAfter((d) => { d.projects.greeter!.ticketPrefix = "fl"; }), /project "greeter": ticketPrefix must be 2 to 5 capital letters/);
  assert.match(errorsAfter((d) => { d.projects.greeter!.ticketPrefix = "TOOLONG"; }), /project "greeter": ticketPrefix must be 2 to 5 capital letters/);
  assert.match(errorsAfter((d) => { d.projects.greeter!.ticketPrefix = "GH"; }), /project "greeter": its ticket prefix "GH" is kept for old GitHub and GitLab ids/);
  assert.match(errorsAfter((d) => { d.projects.greeter!.ticketPrefix = "GL"; }), /"GL" is kept for old/);
  const shared = errorsAfter((d) => { d.projects.greeting = { ...d.projects.greeter!, id: "greeting" }; });
  assert.match(shared, /project "greeting": its ticket prefix "GRT" is also project "greeter"'s; set ticketPrefix/);
  assert.equal(errorsAfter((d) => { d.projects.greeting = { ...d.projects.greeter!, id: "greeting", ticketPrefix: "GRG" }; }), "");
});

test("the factory's own projects have ticket prefixes of their own", async () => {
  const { definitions } = await loadDefinitions(new URL("../../..", import.meta.url).pathname);
  assert.deepEqual(validate(definitions).filter((e) => /ticket ?prefix/i.test(e)), []);
  const prefixes = Object.values(definitions.projects).map(ticketPrefixOf);
  assert.equal(new Set(prefixes).size, prefixes.length);
});

// Intent: CNV-17 - merging is opted in per project, off by default, and only into the project's branch, never main.
test("a project's merge setting is an object of enabled and method, and needs a branch that is not main", () => {
  const merge = (value: unknown, branch?: string) => errorsAfter((d) => {
    const project = d.projects["greeter"]! as { merge?: unknown; branch?: string };
    project.merge = value;
    if (branch === undefined) delete project.branch; else project.branch = branch;
  });
  assert.match(merge(true, "develop"), /merge must be an object/);
  assert.match(merge({ enabled: false, force: true }, "develop"), /merge has no setting "force"/);
  assert.match(merge({ enabled: true, method: "rebase" }, "develop"), /merge.method is "squash" or "merge"/);
  assert.match(merge({ enabled: true }), /merge needs branch/);
  assert.match(merge({ enabled: true }, "main"), /merge never goes into main/);
  assert.equal(merge({ enabled: true, method: "squash" }, "develop"), "");
  assert.equal(merge({ enabled: false }), "");
});

test("the convey project merges its own pull requests into develop, by squash", async () => {
  const conveyor = (await import("../../../factory/projects/conveyor.ts")).default as unknown as { branch: string; merge: { enabled: boolean; method: string } };
  assert.equal(conveyor.merge.enabled, true);
  assert.equal(conveyor.branch, "develop");
  assert.equal(conveyor.merge.method, "squash");
});

// Intent: CNV-33 - Conveyor's code finds the plan, the steps that revise it and the human steps by id, so a renamed
// one would pass and then quietly change the run; validate refuses it, naming the step and the id to use.
test("the steps Conveyor finds by id keep their ids", () => {
  const ask = () => human("Go ahead with {{plan.summary}}?", { timeout: "1d" });
  const withGate = (d: Definitions, steps: { [id: string]: any }, id: string) => {
    steps[id] = ask();
    flowOf(d).splice(1, 0, id);
  };
  assert.equal(errorsAfter((d, steps) => withGate(d, steps, "approve")), "");
  for (const id of ["approve", "clarify", "protect", "protectCheck"]) {
    assert.equal(errorsAfter((d, steps) => withGate(d, steps, id)), "", id);
    for (const renamed of [`${id}2`, id.toLowerCase() === id ? id.toUpperCase() : id.toLowerCase(), "ok"]) {
      assert.match(errorsAfter((d, steps) => withGate(d, steps, renamed)), new RegExp(`step "${renamed}" is a human step.*"approve", "clarify", "protect" or "protectCheck"`), renamed);
    }
  }
  assert.match(errorsAfter((d, steps) => { withGate(d, steps, "approve"); withGate(d, steps, "note"); }), /step "note" is a human step/);

  const rethink = (d: Definitions, steps: { [id: string]: any }, id: string) => {
    steps[id] = { ...steps.plan, revises: "plan" };
    flowOf(d).splice(1, 0, id);
  };
  assert.match(errorsAfter((d, steps) => rethink(d, steps, "rethink")), /step "rethink" revises "plan", and Conveyor finds such steps by id; name it "refine" or "replan"/);
  assert.equal(errorsAfter((d, steps) => rethink(d, steps, "refine")), "");
  assert.equal(errorsAfter((d, steps) => rethink(d, steps, "replan")), "");

  for (const gate of ["approve", "clarify"]) {
    const renamed = errorsAfter((d, steps) => {
      withGate(d, steps, gate);
      const text = JSON.stringify({ steps, flow: flowOf(d) }).replaceAll('"plan"', '"draft"').replaceAll("plan.summary", "draft.summary");
      const { steps: renamedSteps, flow } = JSON.parse(text);
      d.workflows["agent-change"]!.steps = renamedSteps;
      d.workflows["agent-change"]!.flow = flow;
    });
    assert.match(renamed, new RegExp(`step "${gate}" waits on a plan.*no step "plan"`), gate);
    assert.doesNotMatch(renamed, /refers to step|which is not defined/, gate);
  }
});

// Intent: CNV-130 - site settings on a project: CMS (wordpress or, since CNV-140, drupal), docroot, table prefix, snapshot folder.
test("a project's site settings are checked, and a preflight workflow needs them", () => {
  const site = (value: unknown) => errorsAfter((d) => { (d.projects["greeter"] as { site?: unknown }).site = value; });
  const good = { cms: "wordpress", docroot: "." };
  assert.equal(site(good), "");
  assert.equal(site({ ...good, docroot: "web/public", tablePrefix: "shop_", snapshot: "/srv/snapshots/greeter" }), "");
  assert.equal(site({ ...good, cms: "drupal" }), "");
  assert.equal(site({ ...good, cms: "drupal", tablePrefix: "" }), "", "a Drupal site may have no table prefix");
  assert.match(site({ ...good, tablePrefix: "" }), /site\.tablePrefix must be 1 to 20/);
  assert.match(site({ ...good, cms: "joomla" }), /site\.cms is "wordpress" or "drupal"/);
  assert.match(site({ ...good, docroot: "/var/www" }), /site\.docroot must be a folder inside the repository/);
  assert.match(site({ ...good, docroot: "web/../.." }), /site\.docroot must be a folder inside the repository/);
  assert.match(site({ ...good, tablePrefix: "wp-; drop" }), /site\.tablePrefix must be 1 to 20/);
  assert.match(site({ ...good, snapshot: "snapshots/greeter" }), /site\.snapshot must be an absolute folder/);
  assert.match(site({ ...good, multisite: true }), /site has no setting "multisite"/);
  const withPreflight = (value: unknown) => errorsAfter((d) => {
    const project = d.projects["greeter"] as { site?: unknown };
    if (value) project.site = value;
    const steps = d.workflows["fix-and-test"]!.steps as { [id: string]: StepDef };
    steps.setup = { kind: "preflight", timeout: "2m" };
  });
  assert.match(withPreflight(undefined), /project "greeter": workflow "fix-and-test" has a preflight step and the project has no site settings/);
  assert.equal(withPreflight(good), "");
});

// Intent: CNV-131 - a site step needs the project's site settings and an environment that can serve the site.
test("a site step needs project and environment site settings, and a service's keep is true or false", () => {
  const withSite = (projectSite: unknown, environmentSite: unknown) => errorsAfter((d) => {
    if (projectSite) (d.projects["greeter"] as { site?: unknown }).site = projectSite;
    if (environmentSite) (d.environments["node-24"] as { site?: unknown }).site = environmentSite;
    (d.workflows["fix-and-test"]!.steps as { [id: string]: StepDef }).setup = { kind: "site", timeout: "30m" };
  });
  const serve = { serve: "conveyor-serve", database: { host: "db", name: "wordpress", user: "wordpress", password: "wordpress" } };
  const good = { cms: "wordpress", docroot: "." };
  assert.match(withSite(undefined, serve), /project "greeter": workflow "fix-and-test" has a site step and the project has no site settings/);
  assert.match(withSite(good, undefined), /project "greeter": workflow "fix-and-test" has a site step and environment "node-24" has no site settings/);
  assert.equal(withSite(good, serve), "");
  const keep = (value: unknown) => errorsAfter((d) => { d.environments["node-24"]!.services = [{ name: "db", image: "mariadb:10.11", keep: value as boolean }]; });
  assert.equal(keep(true), "");
  assert.match(keep("yes"), /environment "node-24": service "db" keep must be true or false/);
});

// Intent: CNV-129 - a GitLab project may take its tickets from a shared ticket repository and assign them; two projects
// with the same ticket repository and the same code repository could not tell a ticket apart.
test("a GitLab project's ticket repository is a project path, its assignee a login, and no two projects share both repositories", () => {
  const gitlab = (d: Definitions, id: string, tracker: object) => { d.projects[id]!.tracker = { kind: "gitlab", repository: `site/${id}`, ...tracker } as any; };
  assert.equal(errorsAfter((d) => gitlab(d, "greeter", { ticketRepository: "team/retainers", assignee: "Mark_L" })), "");
  assert.match(errorsAfter((d) => gitlab(d, "greeter", { ticketRepository: "retainers" })), /tracker.ticketRepository must be a GitLab project path/);
  assert.match(errorsAfter((d) => gitlab(d, "greeter", { ticketRepository: "team/retainers", assignee: "bad name!" })), /tracker.assignee must be a tracker login/);
  assert.match(errorsAfter((d) => { d.projects["greeter"]!.tracker = { kind: "github", repository: "o/r", ticketRepository: "team/retainers" }; }),
    /tracker.ticketRepository is only for a GitLab tracker/);
  assert.match(errorsAfter((d) => {
    gitlab(d, "greeter", { ticketRepository: "team/retainers", repository: "site/one" });
    gitlab(d, "handbook", { ticketRepository: "Team/Retainers", repository: "Site/One" });
  }), /project "handbook": takes tickets from Team\/Retainers for Site\/One, as project "greeter" does/);
  assert.equal(errorsAfter((d) => {
    gitlab(d, "greeter", { ticketRepository: "team/retainers" });
    gitlab(d, "handbook", { ticketRepository: "team/retainers" });
  }), "");
});

// Intent: CNV-133 - a capture step compares only with a baseline capture that has run, and needs the project's site settings.
test("a capture step's compare names a baseline capture that has run before it, and the project needs site settings", () => {
  const serve = { serve: "conveyor-serve", database: { host: "db", name: "wordpress", user: "wordpress", password: "wordpress" } };
  const captures = (steps: { [id: string]: StepDef }, flow: string[], projectSite: unknown = { cms: "wordpress", docroot: "." }) => errorsAfter((d) => {
    if (projectSite) (d.projects["greeter"] as { site?: unknown }).site = projectSite;
    (d.environments["node-24"] as { site?: unknown }).site = serve;
    const workflow = d.workflows["fix-and-test"]!;
    Object.assign(workflow.steps, { load: { kind: "site", timeout: "30m" }, ...steps });
    workflow.flow = ["setup", "load", ...flow.slice(0, 1), "baseline", "implement", ...workflow.flow.slice(3), ...flow.slice(1)];
  });
  const before: StepDef = { kind: "capture", timeout: "30m" };
  const after: StepDef = { kind: "capture", compare: "before", timeout: "30m" };
  assert.equal(captures({ before, after }, ["before", "after"]), "");
  assert.match(captures({ before, after: { ...after, compare: "nowhere" } }, ["before", "after"]),
    /step "after" compares with "nowhere", which is not a baseline capture step of the workflow/);
  assert.match(captures({ before, after: { ...after, compare: "baseline" } }, ["before", "after"]),
    /step "after" compares with "baseline", which is not a baseline capture step of the workflow/);
  assert.match(captures({ before, after, again: { ...after, compare: "after" } }, ["before", "after", "again"]),
    /step "again" compares with "after", which is not a baseline capture step of the workflow/);
  assert.match(captures({ before, after }, ["after", "before"]), /step "after" refers to step "before", which has not run on every path to it/);
  assert.match(captures({ before, after }, ["before", "after"], null), /project "greeter": workflow "fix-and-test" has a capture step and the project has no site settings/);
});
