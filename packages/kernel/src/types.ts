// The plain-data form of every definition. The TypeScript helpers in define.ts
// write these shapes; the validator, runner, journal and metrics read only them.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Schema = { [key: string]: Json };

export interface Condition { field: string; op: "eq" | "ne" | "empty" | "notEmpty"; value?: Json }
/**
 * A person is asked, instead of the fixer, when a gate in the loop fails in a way only a person can lift: the gate's
 * result says so in `when`. A yes runs the gate again with no round spent; a no goes on to the fixer as before.
 */
export interface Settle { update: string; check: string; fix: string; review: string; until: Condition; max: number }
export interface Ask { gate: string; step: string; when: Condition }
export type RuleName = "protected-path" | "change-size" | "deleted-test" | "binary-or-large" | "secret";
export type RuleMode = "block" | "warn" | "off";
/** A project's settings for the rules checked by code. A rule left out blocks. */
export interface RuleSettings {
  modes?: { [rule in RuleName]?: RuleMode };
  /** Paths added to the defaults. A name with no slash matches at any depth; ** crosses folders. */
  protectedPaths?: string[];
  maxFiles?: number;
  maxLines?: number;
  maxFileBytes?: number;
}
/** A test report a gate command writes: JUnit XML, at a path inside the working tree. */
export interface GateReport { format: "junit"; path: string }
export interface GateCommand { name: string; run: string; report?: GateReport }
export interface Limits { turns: number; minutes: number }

export interface AgentDef {
  type: "agent";
  name: string;
  model: string;
  prompt: { file: string; text?: string };
  tools: string[];
  mcp: string[];
  limits?: Limits;
  /**
   * What the same session is asked, once, when the agent runs out of turns, so that what it has read still gives a
   * result. An agent that has it is also told its turn limit.
   */
  atTurnLimit?: string;
  /** What runs the agent: Claude Code unless it says `pi`, which is opt-in per agent. */
  backend?: "claude-code" | "pi";
}

interface StepBase {
  timeout?: string;
  retries?: number;
  backoff?: string;
  /**
   * The id of an earlier step whose result this step's result replaces for every later read, such as a
   * re-plan that a loop runs: a step runs once in a flow, and later steps read the plan by its id.
   */
  revises?: string;
  /** An agent step whose error ends nothing: later steps read its result as null. */
  optional?: boolean;
}
export type StepDef = StepBase & (
  | { kind: "command"; run: string; /** Any public host for this step alone. Only a shared workflow in factory/workflows/ may say so. */ network?: "open" }
  | { kind: "gate"; gates: GateCommand[] | { from: "project" }; record?: "baseline" }
  | { kind: "agent"; agent: AgentDef; in: string[]; out?: Schema; /** How often a try that used up its turns is followed by one that goes on from its files. */ continues?: number; /** The input, a browser step's output, whose pictures the agent is shown with its prompt. */ pictures?: string; /** Any public host while the agent runs. Only a shared workflow in factory/workflows/ may say so. */ network?: "open" }
  | { kind: "mcp"; server: string; tool: string; args: { [key: string]: Json }; out?: Schema }
  | {
    kind: "human"; question: string; choices: string[];
    /** "unprotected": at its first visit the engine approves by itself (recorded `via: "auto"`) when the plan lists no protected files. */
    auto?: "unprotected";
  }
  | { kind: "deliver"; in: string[] }
  /** Merges the target branch as it is now into the run's change, leaving any conflict markers in the files. */
  | { kind: "update" }
  | { kind: "browser"; in: string[]; checks?: boolean; /** Takes a second look at checks that failed, in a session of its own. */ judge?: AgentDef }
  /** Checks that a site project's snapshot and page list are in place; a failure lists every missing thing and ends the run needs_person. */
  | { kind: "preflight" }
  /** Loads the project's snapshot into the run and serves the site at http://localhost:8080. */
  | { kind: "site" }
  /**
   * After a site step, with the network open: updates WordPress core and plugins, or Drupal core, modules and themes, runs the database upgrades, keeps the
   * file changes in the run's tree and reports what is still pending. Only a shared workflow in factory/workflows/ may hold one.
   * With `repair`, the id of an agent step that repaired a failed update, it is the recheck after it: the install, the
   * database upgrades and the pending check run again. When that agent did not run, it hands on the update's result unchanged.
   */
  | { kind: "site-update"; repair?: string }
  /**
   * After a site step, with the network open: installs the site's locked Composer dependencies, which change no tracked
   * file, then lists what the CMS and Composer offer. `nothing` is true when nothing is offered.
   */
  | { kind: "site-check" }
  /** Passes a site update only when the judge found no page materially different and nothing is still pending. */
  | { kind: "site-verdict" }
  /**
   * Photographs every listed page of the served site and keeps the pictures as run artifacts. Without `compare` it is
   * the baseline, and a page that does not load ends the run needs_person.
   */
  | { kind: "capture"; /** An earlier capture step to compare with: this one then pairs its pages with that one's. */ compare?: string }
);
export type StepKind = StepDef["kind"];

export type EndState = "delivered" | "needs_person" | "failed" | "cancelled";
/** parked: a subscription usage limit or an unreachable model stopped the run, and it goes on by itself at its recorded resume time. */
export type RunState = "queued" | "running" | "waiting" | "parked" | EndState;

export type FlowNode =
  | string
  /**
   * `update` merges the newest target branch in; when that brought nothing, the flow goes on. A merge with no conflict
   * runs `check`. A conflict or a failed check runs `fix`, then `check` and, once it passes, `review` until `until`
   * holds. After `max` fixes the flow goes on as it stands; delivery then leaves the merge out.
   */
  | { settle: Settle }
  | { loop: { step: string; onFail: string[]; max?: number; until?: Condition; asks?: Ask[]; /** Ends the run as needing a person with rounds still left. */ giveUp?: Condition } }
  | { branch: { on: string; cases: { [value: string]: FlowNode[] }; else?: FlowNode[] } }
  | { stop: Exclude<EndState, "delivered"> };

export interface Workflow {
  type: "workflow";
  /** The slug: lower-case letters and digits separated by single dashes. Projects, labels and run records name it. */
  id: string;
  /**
   * A human-readable name. Optional so that workflows written before it, and stored run graphs, still load and replay;
   * without one, the slug stands in for it (see `workflowTitle`).
   */
  title?: string;
  steps: { [id: string]: StepDef };
  flow: FlowNode[];
  /**
   * Delivers vendor updates (a site update) instead of hand-written code. Only a shared workflow in factory/workflows/
   * may hold it; its rules and delivery follow from it: see `vendorRules` and the deliver step's description.
   */
  vendor?: VendorDelivery;
}

/** The steps a vendor delivery is described from: the `site-update` step's result and the risk report. */
export interface VendorDelivery { result: string; risk: string }

/**
 * How a project's app is started and looked at in a browser, so that a change that shows on a page can be shown as
 * a picture of the old version beside the new one. The app runs in the run's container with no network; the browser
 * is a container of its own that shares only that container's network.
 */
export interface BrowserSettings {
  /** Starts the app and keeps running, from the repository root, such as "bash scripts/e2e-env.sh bash scripts/e2e-server.sh". */
  start: string;
  /** Commands run once before the app is started, with no network, such as a build the app needs. */
  prepare?: string[];
  port: number;
  /** An address, below the app's own origin, that answers once the app is ready. */
  ready: string;
  /** How long the app may take to answer at `ready`. Default 4 minutes. */
  startTimeout?: string;
  /** The test account a page that needs a sign-in uses. Its values are read from a file of the repository, never from a person's account. */
  signIn?: {
    at: string;
    /** A file of the repository that holds KEY=value lines, such as .env.e2e. */
    file?: string;
    fields: { selector: string; value?: string; /** A name in `file`. */ env?: string }[];
    submit: string;
  };
  /** Paths that count as visible: a change to none of them is not looked at in a browser. `*` stays in a folder, `**` crosses folders. */
  visible: string[];
  /** The Playwright image, named by its digest. */
  image: string;
  /** The Playwright version the image must be: the one the project's lockfile holds, unless `conveyorPlaywright` is set. */
  playwright: string;
  /** The project has no Playwright of its own, so its lockfile is not compared and Conveyor's `playwright` is used as it is. */
  conveyorPlaywright?: boolean;
  foundryPlaywright?: boolean;
  /** Text that a page shows when an outside service was not reachable, as regular expressions. */
  offline?: string[];
  /** Outside hosts that a page asks for without needing them, such as a font host: a request to one that fails does not make the page an offline state. */
  optionalHosts?: string[];
  /**
   * The project's own browser tests, run as an ordinary gate on both versions: `run` starts from the repository root with
   * the app already up (E2E_BASE_URL) and the browser reachable (PW_TEST_CONNECT_WS_ENDPOINT), with retries off, and writes a
   * JUnit report at `report`. The app starts fresh each time, so its fake data is reset.
   */
  tests?: { run: string; report: GateReport };
  /** What happens to the ticket's own checks: "evidence" uses them once (default); "keep" also adds them to `suite`, the project's own suite folder, in the same change request. */
  ticketChecks?: "evidence" | "keep";
  suite?: string;
  /** A ticket check that still fails after 2 fix rounds: "open" delivers with "Not met" (default); "stop" ends the run needing a person. */
  unmet?: "open" | "stop";
}

/**
 * Labels added to and removed from an issue at a moment of its run. Adding a scoped label (`stage::review`) also removes
 * the labels of its scope that the project's other moments add, so those need no `remove`. A scoped label of `start`
 * goes when the run is cancelled, or when the issue of a stopped run is closed.
 */
export interface LabelChange { add?: string[]; remove?: string[] }

export interface TrackingSettings {
  /**
   * The change request's title. `pattern` holds {type}, {number} and {subject}, such as "{type}: #{number} {subject}".
   * The type is the first value of `types` whose label the ticket has, else `fallback`; no model chooses it.
   * "{type}: {subject}" starts the subject in lower case. A ticket that says how to title its change request comes first.
   */
  title?: { pattern: string; types: { [label: string]: string }; fallback: string };
  /** Labels of the issue when its run starts, when its change request is opened for review, and when that is merged. */
  labels?: { start?: LabelChange; review?: LabelChange; merge?: LabelChange };
  /** Whether a merge closes the issue. Default: it stays open. */
  closeOnMerge?: boolean;
}

/**
 * A website whose security updates Conveyor runs. Conveyor only reads the snapshot folder: it holds `db.sql.gz`, a
 * gzipped SQL dump that is not empty, and `files/`, the contents of wp-content/uploads (sites/default/files for Drupal). A separate process puts it there.
 */
export interface SiteSettings {
  /** WordPress without multisite, or Drupal managed by Composer (no major core upgrades). */
  cms: "wordpress" | "drupal";
  /** The site's root inside the repository, such as "." or "web". */
  docroot: string;
  /** The database table prefix. Default `wp_` for WordPress, none for Drupal. */
  tablePrefix?: string;
  /** An absolute folder. Default `$XDG_DATA_HOME/conveyor-snapshots/<project id>/`. */
  snapshot?: string;
}

export interface Project {
  type: "project";
  id: string;
  /**
   * What starts the project's ticket ids, such as FLT in FLT-12: 2–5 capital letters, unique among projects, and not
   * GH or GL. Worked out from the id when not set: fleet → FLT, client-registry → CR.
   */
  ticketPrefix?: string;
  repo: string;
  branch?: string;
  tracker?: { [key: string]: Json };
  environment: string;
  gates: GateCommand[];
  /** The default workflow's id; always one the project offers. */
  workflow: string;
  /**
   * The ids of the workflows the project offers, shared ones or its own from factory/workflows/<project>/. `workflow` is
   * always one of them and stays the default; each `labels` value must be one. Unset: `workflow` and the `labels` values.
   */
  workflows?: string[];
  /** Ticket label to workflow id. The first entry whose label the ticket has wins. */
  labels?: { [label: string]: string };
  limits?: { concurrent?: number };
  egress?: string[];
  /** Tracker logins that may answer a waiting plan in an issue comment. None: only the CLI and MCP can. */
  approvers?: string[];
  /**
   * Who may approve a plan from the web page's Now page: each Tailscale login, as Tailscale Serve passes it on, and the
   * approver it is, one of `approvers`. None: plans are not approved from the page.
   */
  pageApprovers?: { [tailscaleLogin: string]: string };
  /** True while the project is not watched, such as one whose repository the token was not given: no error is reported for it. */
  paused?: boolean;
  /**
   * How an approver answers a waiting plan on the ticket besides the command, which always works. `command` (the
   * default): only the command. `thumbs-up`: also a thumbs-up on Conveyor's own comment. `plain-words`: also a short
   * fixed list of whole-comment phrases, such as "Plan approved".
   */
  approval?: "command" | "thumbs-up" | "plain-words";
  /**
   * How a person allows the protected files a plan lists. `thumbs-up` (the default): approving the plan, by a thumbs-up or
   * the approve command, allows exactly those files. `typed`: only an `allow:` line in the approve command does.
   */
  protectedOk?: "thumbs-up" | "typed";
  /**
   * The ticket label that lets a plan go on without waiting, when an approver added it before the plan was ready.
   * `conveyor:no-plan-review` when not set. It never skips a question, a plan that lists a protected file, or a replan.
   */
  noPlanReviewLabel?: string;
  rules?: RuleSettings;
  /** Looks at the change in a browser, before and after. Without it no run starts an app. */
  browser?: BrowserSettings;
  /** How the project's tickets and change requests are kept: the change request's title, the issue's labels, what a merge does. */
  tracking?: TrackingSettings;
  /**
   * What a step that changes a manifest or lockfile leads to. `fetch-only` (the default): one stage fetches the
   * packages from the registries with install scripts off, then builds offline. `stop`: the ticket ends needs_person.
   */
  dependencies?: "fetch-only" | "stop";
  /**
   * Whether Conveyor merges its own change request once the run's gates passed and the forge says it has no conflicts.
   * Absent means off. It merges only into `branch`, never into `main`; `method` is squash when not set. A request that
   * cannot be merged stays open, and the run says why.
   */
  merge?: { enabled: boolean; method?: "squash" | "merge" };
  /** The website the project is, for a workflow with a `preflight` step. */
  site?: SiteSettings;
}

/** A container beside the run's own, such as a database, reached by its name. */
export interface Service {
  name: string;
  image: string;
  env?: { [name: string]: string };
  command?: string[];
  /** A shell command in the service's container that succeeds once it serves. */
  ready?: string;
  /**
   * The directory that holds the service's data, such as /var/lib/postgresql. Its files as setup left them
   * are put back before every gate command. Without it, the service starts again from its image.
   */
  data?: string;
  /** The service's memory limit in MiB; 2048 when absent. */
  memoryMb?: number;
  /** Its data is kept as the run leaves it: never copied, never put back before gates, never started again. */
  keep?: boolean;
}

export interface Environment {
  type: "environment";
  id: string;
  image?: string;
  /** A file in factory/environments, built with no context files. */
  dockerfile?: string;
  /** The Dockerfile's text, put here by the loader. */
  dockerfileText?: string;
  services?: Service[];
  /** Where installed packages are, as an agent that can only read is told: such as "node_modules at the repository root". */
  packages?: string[];
  /** Run in order on the base commit, the only time the run may reach the egress list. */
  setup?: string[];
  egress?: string[];
  limits?: { cpus?: number; memoryMb?: number; pids?: number };
  /** How a `site` step serves a site project's copy. */
  site?: {
    /** Starts the web server in the background, from the repository root, with SITE_ROOT set to the docroot; it answers on port 8080. */
    serve: string;
    /** The database the copy is loaded into, in one of the services. */
    database: { host: string; name: string; user: string; password: string };
  };
}

export interface McpServer {
  type: "mcp";
  name: string;
  /** Starts a server on stdio, run in the factory repository. */
  command?: string[];
  /** Reaches a running server over Streamable HTTP. */
  url?: string;
  /** The version the server must report when it is connected to. */
  version: string;
  /** The tools steps and agents may call. */
  tools: string[];
}

export interface McpLock {
  servers: { [server: string]: { version: string; tools: { [tool: string]: { schemaHash: string; outputSchema?: Schema } } } };
}

export interface Definitions {
  workflows: { [id: string]: Workflow };
  /** Workflows that belong to one project, from factory/workflows/<project>/, which no other project sees. */
  projectWorkflows?: { [project: string]: { [id: string]: Workflow } };
  agents: { [name: string]: AgentDef };
  projects: { [id: string]: Project };
  environments: { [id: string]: Environment };
  mcp: { [name: string]: McpServer };
  lock: McpLock | null;
  /** Problems found while loading, such as two files defining one id. */
  loadErrors: string[];
}

export interface Ticket {
  id: string;
  title: string;
  body: string;
  comments: string[];
  labels: string[];
  /** 1 is the most urgent. */
  priority: number;
  /** The branch a delivery goes to, when it is not the one the ticket's id and title name. Set by Conveyor, never read from a tracker. */
  branch?: string;
  /** Set when the run revises a change request that was delivered: the branch head it starts from, and the target branch's commit to merge in when the branch lacks it. */
  revise?: { head: string; /** The target branch's newest commit, which the revised branch holds and its pictures are compared with. Older runs hold the commit the change request was first made on. */ originalBase?: string; /** The pages the first run looked at, as it named them. */ pages?: Json[]; merge?: string; round: number; /** It only brings the branch up to date with the target branch, so it is not one of the revisions a change request gets: `merge` with no agent, `agent` where git or the gates need one. */ catchUp?: "merge" | "agent"; /** The comment that asked for it, so that a restart never starts it twice. */ command?: string; /** Why the failed checks could not be read, when they could not. */ checksUnread?: string };
}

export interface Usage { inputTokens: number; outputTokens: number; costUsd: number; turns: number }

/** A finished step execution. Routing reads nothing else. */
export interface StepRecord { step: string; status: "succeeded" | "failed" | "error"; output: Json; error?: string }
