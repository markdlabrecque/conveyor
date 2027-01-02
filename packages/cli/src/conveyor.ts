#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Agents, PI_PROVIDERS, type PiOptions } from "@conveyor/agent";
import { askService } from "@conveyor/ask-agent";
import {
  benchDefinitions, ceiling, checkCases, formatChecks, formatRolePlan, formatRoleReport, formatRoleScores, loadSuite, pinStarts, planRole, roleScores, runRole, startsFor, planRoleBench, runRoleBench, compareBench, describePlan, formatCeiling, formatComparison, formatScores, formatTrials, keepReadme, lastingPlaces, loadCases, loadReviewSet, parseModelFlags, pendingReviews, pinCases, reviewSetDir, writeRealStarts, reviewStep, runBench, runReviewBench, savedResults, savedReviews, scoreModel, withModels,
} from "@conveyor/bench";
import {
  acquire, holdFactory, addLinks, answerWaiting, diagnose, diagnosisLines, LINKS_RUN, openLinks, removeLinks, UNDER_WAY_NOTE, underWay, type Link, Artifacts, checkProject, MERGED_LOOKED_AT, clean as cleanUp, compare, diskUsed, durationMs, Engine, formatCheck, formatMetric, gateLimitMs, GROUPS, healthLine, LastGood, loadDefinitions, lockPath, LocalExecutor, migrateTickets,
  DEFAULT_CONCURRENCY, parseAllowHost, parseSince, parseTicket, queue, readHealth, type TokenHealth, replay, repoPath, Scheduler, SqliteJournal, standing, stats, byEitherName, dropEnv, factoryHolder, namedEnv, namedFolder, validate, ValidationError, VERSION, watchesFolder, workflowOf, writeHealth, type FactoryProblem, type Loaded,
  factoryFolder, isPlainFactory, shortVersion, type Executor, type Group, type PollHealth, type Project, type Workflow,
} from "@conveyor/kernel";
import { McpSteps, writeLock } from "@conveyor/mcp-steps";
import { DockerExecutor, conveyorImages } from "@conveyor/sandbox";
import {
  DEFAULT_SERVER, foreignCopy, GitHubApp, Intake, LocalForge, projectTicketNumber, TicketDeliverer,
} from "@conveyor/trackers";
import { issueLink, tracked, viewHandler } from "@conveyor/web";
import { connect } from "./github-connect.ts";
import { setupProject } from "./project-setup.ts";
import { leftForAnother, mergedBasesReader, signIn, type Credentials } from "./sign-in.ts";
import { confirmFill, discardUnconfirmed, localFactory, namedFactory, serveFactory } from "./local-factory.ts";
import * as service from "./service.ts";
import { readNotifySettings, sendNotification, watchRuns } from "./notify.ts";
import { installSkill } from "./skill.ts";
import { renewToken, TokenWatch } from "./token-renewal.ts";

const USAGE = `convey <command> [options]

  validate [--commit <c> | --dirty]    also lists each MCP server's tools and compares them with the lock file
  mcp lock                             write factory/mcp.lock.json from the servers in the working factory/mcp.ts; a plain
                                       folder gets mcp.lock.json at its top
  run --project <id> --ticket <file.json>... [--commit <c> | --dirty] [--graph <export.json>]
  run --resume
  replay <run> [--definitions <commit> | --dirty]
  stats [--by workflow,step,project,model,commit] [--since 7d] [--project <id>] [--workflow <id>]
        [--run <id>] [--compare <version> <version>] [--json]
  export [<workflow> [--project <p>]] [--commit <c> | --dirty]
  serve [--port <n>]                   on 127.0.0.1 (default port 4680): the web page of runs with its Ask panel, and the MCP
                                       server at /mcp, which asks for a bearer token; and the intake of GitHub
                                       and GitLab projects, every 30 seconds, with the tokens in
                                       CONVEYOR_GITHUB_TOKEN and CONVEYOR_GITLAB_TOKEN (server: CONVEYOR_GITLAB_URL)
                                       --allow-host <name> is one more host name the page and its Ask panel answer to, over https
                                       through a proxy on this computer such as Tailscale Serve (default: CONVEYOR_ALLOW_HOST, or
                                       none); /mcp stays on loopback names
                                       --demo shows made-up tickets in progress under the registered projects (not sample or pilot)
                                       on the Now and Plans pages; nothing real is started: no intake of trackers, and unfinished runs are not resumed
  serve --stdio                        the MCP server alone, on stdin and stdout
  bench list                           the cases in factory/bench
  bench run [--definitions <commit>] [--model <role>=<model>]... [--trials <n>] [--case <id,...>] [--stop-at-usd <n>] [--yes] [--json]
                                       runs each case n times (default 3) through the engine with a local forge,
                                       saved in the bench folder (below); without --yes it prints the most it could cost and stops
  bench compare <a> <b> [--json]       two variants, case by case, from the saved trials; a variant is a commit, or
                                       <commit>+<role>=<model> for a run with that agent's model swapped
  bench roles [--round <n>] [--stop-at-usd <n>] [--definitions <commit>] [--yes] [--json]
                                       replays the role benchmark in factory/bench/roles.ts: each role alone from its fixed
                                       starts on the baseline model and the cheaper one, the reviewer's labelled faults, and
                                       the rounds of whole-run swaps beside them; applies the margin and saves a switch-or-keep
                                       verdict per role under the definitions commit. Saved trials are reused. Without --yes
                                       it prints the most it could cost and stops
  bench check [--case <id,...>]        runs each real case's hidden check, with no model, on the base with nothing done, on the
                                       change the ticket was delivered as, and on that change without the files the check is
                                       about: it must fail, pass, fail. Fetches each repository once into the bench cache (below)
  bench real-starts [--case <id,...>] [--journal <file>]
                                       writes the planner and implementer start of each real case: the implementer plays the plan
                                       the case's journal run was approved with, read (never written) from the service's journal
                                       or --journal. The implementer is checked by the case's hidden check; the planner by its expects (no
                                       question, the files the hidden check is about listed). Run bench pin after it
  bench pin                            writes each case's base commit into its case.json, and each start's input pin into its start.json; --start names only some starts, by case/name or name (a start of a case with a browser is pinned on Docker alone)
  bench role <role> [--model <id>] [--start a,b] [--trials <n>] [--stop-at-usd <n>] [--definitions <commit>] [--yes] [--json]
                                       measures one role alone from the fixed starts in factory/bench/<case>/starts: each trial
                                       is a run through the engine whose earlier agents are played from the start's data and
                                       whose measured call goes to the model (default: the role's own). Writing roles are judged
                                       by the case's gates and the start's check on the step's commit, reading roles by the start's expects
                                       (a planner's answer: asks, files, avoid, says), a command on their output, or the
                                       reviewer's planted faults. Saved by start hash in the bench folder's role/<commit>/<role>=<model>, so a
                                       rerun runs only the missing trials; a start whose input drifted from its pin is void.
                                       Without --yes it prints the most it could cost and stops
  bench review [--model a,b] [--trials <n>] [--stop-at-usd <n>] [--definitions <commit>] [--item <id,...>] [--yes] [--json]
                                       scores the reviewer prompt of a definitions commit on the labelled diffs in
                                       packages/trackers/test/fixtures/reviews/labelled: recall per fault kind, false alarms
                                       on clean diffs, cost, time. Each review is saved by commit and model in
                                       the bench folder's review/, so a rerun runs only the missing ones; without --yes it only
                                       scores what is saved
  project check <id> [--json]          builds the image, runs setup, then every gate on the base commit three times,
                                       with no model call: time, peak memory, gates that fail or vary, gates that
                                       tried the network. Exits 1 when the project is not ready
  project setup <id> --repo <path> [--environment <id>] [--branch <b>]
                                       writes factory/projects/<id>.ts and copies the default careful and quick
                                       workflows into factory/workflows/<id>/ as YAML, the project's own to edit;
                                       a plain folder gets projects/ and workflows/<id>/ at its top; never overwrites a file.
                                       project commands without --factory, --data or CONVEYOR_HOME change the installed
                                       service's factory, <data>/factory
  status                               the service's last poll per project, its errors, queue and disk used
  clean [--workspaces 14d] [--artifacts 90d] [--images 30d] [--dry-run]
                                       removes what Conveyor made and no longer needs; never the journal or a run not ended
  service install|uninstall|status|logs [--name conveyor]
                                       Conveyor as a systemd user unit (Linux): restarts on failure, starts at boot where lingering is on.
                                       Install copies Conveyor at --commit (default HEAD) of --source (default: this checkout) to
                                       <data>/versions and runs the copy; data is $XDG_DATA_HOME/conveyor/<name> (~/.local/share), refused
                                       inside a git worktree unless --force; --move-existing moves the checkout's .conveyor there
                                       --port <n> is the port it serves on (default 4680; 0 takes a free one at each start)
                                       --allow-host <name|none> is serve's; install, upgrade and rollback keep the one set before
                                       Its factory is <data>/factory, filled at the first start from the factory it ran before (a
                                       fresh install: the copy's own), never overwritten; --factory names another, kept by later installs
  service upgrade [--to <commit>] [--source <checkout>]
                                       validates the new copy, backs up the journal, stops (steps finish or checkpoint), switches,
                                       checks health, and goes back by itself when it does not start; keeps the last two versions.
                                       A version that cannot load <data>/factory is refused
  service rollback                     the same switch, to the previous version; leaves <data>/factory as it is, and is refused
                                       when that version reads plain folders but cannot load it
  github connect [--app-name <n>] [--organization <org>]
                                       registers Conveyor's GitHub App (manifest flow on a loopback address) and keeps its
                                       id and key as encrypted credentials; then install the app on the repositories
  service credential gitlab-token --renew  rotates the stored GitLab token with itself and keeps the new one (the service also does it from 10 days before expiry)
  service credential <name>            reads the value on stdin, encrypts it with systemd-creds --user for the unit
                                       (github-token, gitlab-token, mcp-token, claude-oauth-token, anthropic-api-key)
  tickets migrate [--apply] [--rollback]
                                       gives runs with GH-n or GL-n ids their project's prefix (SHP-n), keeping the old id
                                       as an alias; prints the plan per project and changes nothing without --apply. --apply
                                       backs up the journal to <data>/backups first and needs the service stopped;
                                       --rollback --apply gives them their old ids back
  gate list
  gate answer <run> <step> --choice <value> [--comment <text>]
  link <ticket> --after <ticket>...    the ticket's new runs do not start until it no longer waits for these tickets
  unlink <ticket> --after <ticket>...  it no longer waits for them
  links                                each ticket that waits, and the ticket it waits for
  cancel <run>
  retry <run> [--from <step>]          goes on with a failed or needs_person run from a checkpoint (default: the step that
                                       failed): finished steps are reused, nothing in the journal is rewritten. A step
                                       that reached its own limit goes on from its files; --from <step> starts it over

  --factory <dir>        git repository holding factory/, or a plain factory folder with projects/, agents/... at its top
                         (default: the current directory; for project commands, the installed service's <data>/factory). A plain folder is read as it is; each run saves the version it
                         used in <data>/factories/, and --commit and --definitions take that id (folder-…) or a unique start of it
  --data <dir>           journal, artifacts and workspaces (default: CONVEYOR_HOME, or <factory>/.conveyor; the service: $XDG_DATA_HOME/conveyor/<name>,
                         which stats, replay, gate list, link, unlink, links and status read too when a service of that --name is installed)
                         The bench keeps its results in $XDG_DATA_HOME/conveyor/bench (~/.local/share), its fetched repositories
                         and working copies in $XDG_CACHE_HOME/conveyor/bench (~/.cache); CONVEYOR_HOME moves neither, --data
                         puts both in <data>/bench
  --executor docker|local  where steps run (default: CONVEYOR_EXECUTOR, or docker); local isolates nothing
  --concurrency <n>      runs at once (default 2); service install, upgrade and rollback keep it
  --stop-seconds <n>     how long a step may finish after the service is asked to stop (default 60)
  --daily-cap <usd|none> start no new run once the last 24 hours cost this much at list price (default:
                         CONVEYOR_DAILY_CAP, or none); runs that have started finish
  --otlp-endpoint <url>  send each finished run's trace (default: OTEL_EXPORTER_OTLP_ENDPOINT; off when unset)
  --pi-provider <name>   the provider an agent that says \`backend: pi\` runs on: pi-claude-subscription (default; Claude through the
                         extension, on the Claude setup token) or anthropic (Pi's own provider, on an API key). CONVEYOR_PI_PROVIDER too.
  --pi-thinking <level>  Pi's thinking level: off, minimal, low, medium (default), high, xhigh or max. CONVEYOR_PI_THINKING too.`;

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    factory: { type: "string" }, data: { type: "string" }, commit: { type: "string" }, dirty: { type: "boolean" },
    project: { type: "string" }, ticket: { type: "string", multiple: true }, graph: { type: "string" }, resume: { type: "boolean" },
    definitions: { type: "string" }, by: { type: "string" }, since: { type: "string" }, workflow: { type: "string" },
    compare: { type: "string" }, json: { type: "boolean" }, choice: { type: "string" }, comment: { type: "string" },
    concurrency: { type: "string" }, "daily-cap": { type: "string" }, from: { type: "string" }, trials: { type: "string" }, case: { type: "string" }, journal: { type: "string" }, start: { type: "string" }, model: { type: "string", multiple: true }, item: { type: "string" }, "stop-at-usd": { type: "string" }, round: { type: "string" }, yes: { type: "boolean" }, run: { type: "string" }, port: { type: "string" }, "allow-host": { type: "string" }, executor: { type: "string" }, stdio: { type: "boolean" }, demo: { type: "boolean" }, "otlp-endpoint": { type: "string" }, "pi-provider": { type: "string" }, "pi-thinking": { type: "string" }, name: { type: "string" }, "app-name": { type: "string" }, organization: { type: "string" }, credentials: { type: "string" },
    "stop-seconds": { type: "string" }, workspaces: { type: "string" }, artifacts: { type: "string" }, images: { type: "string" },
    repo: { type: "string" }, environment: { type: "string" }, branch: { type: "string" },
    "dry-run": { type: "boolean" }, apply: { type: "boolean" }, rollback: { type: "boolean" }, source: { type: "string" }, to: { type: "string" }, force: { type: "boolean" }, "move-existing": { type: "boolean" }, "no-start": { type: "boolean" }, "purge-credentials": { type: "boolean" }, renew: { type: "boolean" }, follow: { type: "boolean" }, lines: { type: "string" }, help: { type: "boolean" }, after: { type: "string", multiple: true },
  },
});

const named = resolve(flags.factory ?? ".");
// The service keeps its data outside every checkout. `status` finds it when this name has a service installed.
const askedName = flags.name ?? service.defaultName();
const serviceName = /^[a-z][a-z0-9-]{0,62}$/.test(askedName) ? askedName : "conveyor";
const serviceData = service.dataDirectory(serviceName);
// So do the commands that only read runs, and those of ticket links, which the service's scheduler reads. Those that
// start, change or remove a run keep to the checkout's folder.
const readsRuns = ["stats", "replay", "link", "unlink", "links"].includes(positionals[0] ?? "") || (positionals[0] === "gate" && positionals[1] === "list");
const readsService = !flags.help && flags.data === undefined && namedEnv("HOME") === undefined && readsRuns && service.isInstalled(serviceName);
// `convey project` without --factory changes the installed service's own factory, with its data.
const editsService = !flags.help && positionals[0] === "project" && flags.factory === undefined && flags.data === undefined && namedEnv("HOME") === undefined && service.isInstalled(serviceName);
const dataDir = resolve(flags.data ?? namedEnv("HOME")
  ?? (positionals[0] === "service" || readsService || editsService || (positionals[0] === "status" && service.readState(serviceData)) ? serviceData : namedFolder(named, ".")));
if (readsService) console.error(`reading the installed service's data: ${dataDir} (--data names another folder)`);
// The service's unit names a copy of Conveyor in its versions folder, which means its factory in <data>/factory.
const serving = positionals[0] === "serve" && !flags.stdio && !flags.help ? serveFactory(named, dataDir) : null;
const root = serving?.root ?? (editsService ? namedFactory(serviceData, service.readState(serviceData)?.factory) ?? localFactory(serviceData) : named);
if (editsService) console.error(`changing the installed service's factory: ${root} (--factory names another)`);
const source = { ...(flags.commit && { commit: flags.commit }), ...(flags.dirty && { dirty: true }), data: dataDir };
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const mcp = new McpSteps({ cwd: root });
// A secret comes from the environment (development), or from a file of the unit's
// credentials directory (the service). Neither is passed on to a step or a server.
const fromFile = (name: string): string | undefined => {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  const path = dir && join(dir, name);
  return path && existsSync(path) ? readFileSync(path, "utf8").trim() || undefined : undefined;
};
function secret(name: service.CredentialName, take = false): string | undefined {
  const variable: string = service.CREDENTIALS[name];
  const own = variable.startsWith("CONVEYOR_") ? variable.slice("CONVEYOR_".length) : null;
  const value = (own ? namedEnv(own) : process.env[variable]) || fromFile(name);
  if (take && own) dropEnv(own);
  else if (take) delete process.env[variable];
  return value;
}
const githubToken = secret("github-token", true);
const githubAppId = secret("github-app-id", true);
const githubAppKey = secret("github-app-key", true);
const githubApi = namedEnv("GITHUB_API");
const githubApp = githubAppId && githubAppKey ? new GitHubApp({ appId: githubAppId, privateKey: githubAppKey, ...(githubApi && { api: githubApi }) }) : undefined;
dropEnv("GITHUB_API");
const gitlabToken = secret("gitlab-token", true);
/** The GitLab token in use. A renewal replaces it, and every client reads it afresh. */
let gitlabLive = gitlabToken ?? "";
const gitlabServer = namedEnv("GITLAB_URL") || DEFAULT_SERVER;
dropEnv("GITLAB_URL");
/** What Conveyor signs in to a project's tracker with; `signIn(project, credentials)` decides which, if any. */
const credentials: Credentials = {
  ...(githubToken && { githubToken }), ...(githubApp && { githubApp }), ...(githubApi && { githubApi }),
  ...(gitlabToken && { gitlabToken: () => gitlabLive }), gitlabServer,
};

function executor(): Executor {
  const name = flags.executor ?? (namedEnv("EXECUTOR") || "docker");
  if (name === "local") return new LocalExecutor();
  if (name !== "docker") throw new Error(`--executor takes docker or local, not "${name}"`);
  return docker();
}

let madeDocker: DockerExecutor | undefined;
/** One per process: it removes its own containers on a signal. */
function docker(): DockerExecutor {
  if (madeDocker) return madeDocker;
  // The proxy adds the credential outside the run's container. A subscription token comes first.
  const upstream = "https://api.anthropic.com";
  const oauth = secret("claude-oauth-token");
  const key = secret("anthropic-api-key");
  const model = oauth ? { upstream, header: "authorization" as const, value: oauth }
    : key ? { upstream, header: "x-api-key" as const, value: key } : undefined;
  const sandbox = (madeDocker = new DockerExecutor({ cacheDir: join(dataDir, "cache"), ...(model && { model }) }));
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    process.once(signal, () => {
      sandbox.disposeAllSync();
      process.exit(code);
    });
  }
  return sandbox;
}

const warn = (message: string) => console.error(`warning: ${message}`);

/** The forge a project's `tracker` names. A local one is a bare repository, its path relative to the factory. */
const deliverer = new TicketDeliverer((project) => {
  const access = signIn(project, credentials);
  if (access.tracker) return access.tracker.forge();
  if (access.hosted) throw new Error(`delivery to ${access.repository} needs to sign in: ${access.reason}`);
  const { kind, path } = project.tracker ?? {};
  if (kind !== "local" || typeof path !== "string" || !path) {
    throw new Error('delivery needs tracker: { kind: "github", repository: "<owner/name>" }, { kind: "gitlab", repository: "<group/name>" } or { kind: "local", path: "<a bare git repository>" }');
  }
  return new LocalForge(repoPath(root, dataDir, path));
});

/**
 * Makes or updates the copy of a hosted project's repository, as the poll does. Without the token an existing copy
 * is used as it is, when it is one the poll will accept.
 */
async function updateCopy(project: Project): Promise<void> {
  const where = signIn(project, credentials);
  if (!where.hosted) return;
  if (where.tracker) {
    console.error(`updating the copy of ${where.repository}`);
    return where.tracker.forge().mirror(project.repo);
  }
  const variable = where.missing!;
  if (!existsSync(project.repo)) throw new Error(`there is no copy of ${where.repository} yet, and ${variable} is not set: set it, and this command makes the copy`);
  const foreign = await foreignCopy(project.repo, where.repository);
  if (foreign) throw new Error(foreign);
  warn(`${variable} is not set, so the copy of ${where.repository} is checked as it was last updated`);
}

/** The settings of the opt-in Pi backend. Claude Code runs every agent that does not say `backend: pi`. */
function piSettings(): PiOptions {
  const provider = flags["pi-provider"] ?? namedEnv("PI_PROVIDER");
  const thinking = flags["pi-thinking"] ?? namedEnv("PI_THINKING");
  if (provider && !(PI_PROVIDERS as readonly string[]).includes(provider)) throw new Error(`--pi-provider takes ${PI_PROVIDERS.join(" or ")}, not "${provider}"`);
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  if (thinking && !levels.includes(thinking)) throw new Error(`--pi-thinking takes ${levels.join(", ")}, not "${thinking}"`);
  return { ...(provider && { provider: provider as PiOptions["provider"] }), ...(thinking && { thinking: thinking as PiOptions["thinking"] }) };
}

function engine() {
  const otlpEndpoint = flags["otlp-endpoint"] ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  return new Engine({
    store: new SqliteJournal(join(dataDir, "journal.sqlite")),
    dataDir,
    backends: {
      mcp,
      deliver: deliverer,
      agent: new Agents({ mcp, ...(otlpEndpoint && { otlpEndpoint }), warn, pi: piSettings() }),
    },
    executor: executor(),
    ...(otlpEndpoint && { otlpEndpoint }),
    ...(dailyCap() !== undefined && { dailyCapUsd: dailyCap()! }),
    warn,
  });
}

function concurrency(): number {
  const value = Number(flags.concurrency ?? DEFAULT_CONCURRENCY);
  if (!Number.isInteger(value) || value < 1) throw new Error("--concurrency must be 1 or more");
  return value;
}

/** The cap in list-price dollars, or undefined for none. */
function dailyCap(): number | undefined {
  const text = flags["daily-cap"] ?? namedEnv("DAILY_CAP") ?? "none";
  if (text === "none" || text === "") return undefined;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) throw new Error('--daily-cap takes a number of dollars above 0, or "none"');
  return value;
}

const scheduler = (conveyor: Engine) => new Scheduler(conveyor, { concurrency: concurrency(), ...(dailyCap() !== undefined && { dailyCapUsd: dailyCap()! }) });

async function drain(conveyor: Engine, only?: string[]): Promise<number> {
  const states = await scheduler(conveyor).drain(only);
  // A run the scheduler did not start, such as one held by the daily cap or parked until its limit lifts, says why.
  for (const runId of only ?? []) {
    const run = await conveyor.store.run(runId);
    if (run && !states.has(runId)) console.log(`${runId}  ${run.ticket}  ${run.workflow}  ${run.state}${run.reason ? `  ${run.reason}` : ""}`);
  }
  for (const [runId, state] of states) {
    const run = (await conveyor.store.run(runId))!;
    console.log(`${runId}  ${run.ticket}  ${run.workflow}  ${state}${run.reason ? `  ${run.reason}` : ""}`);
    if (state === "failed" || state === "needs_person") await printDiagnosis(conveyor, runId);
    if (state === "failed" || state === "needs_person") console.log(`  goes on with: convey retry ${runId}`);
    if (state === "needs_person") await printStopped(conveyor, runId);
    if (state === "delivered") {
      for (const step of await conveyor.store.steps(runId)) {
        if (step.kind !== "deliver") continue;
        const { url, branch } = step.output as { url: string; branch: string };
        console.log(`  ${branch}  ${url}`);
      }
    }
  }
  return [...states.values()].every((s) => s === "delivered" || s === "waiting" || s === "parked") ? 0 : 1;
}


/** Why a run that failed or needs a person stopped, and what to do about it, as the comments and tools say it. */
async function printDiagnosis(conveyor: Engine, runId: string): Promise<void> {
  const found = diagnose(await conveyor.store.events(runId));
  if (found) console.log(diagnosisLines(found, "plain").join("\n"));
}

/** What a run that needs a person stopped on: the failed gates with their output, or the blocking findings. */
async function printStopped(conveyor: Engine, runId: string): Promise<void> {
  const finished = (await conveyor.store.events(runId)).findLast((e) => e.type === "run.finished");
  const output = finished?.payload.stopped?.output;
  const indent = (text: string) => text.replace(/^/gm, "    ");
  for (const result of output?.results ?? []) {
    if (!output.failures.includes(result.name)) continue;
    console.log(`  gate ${result.name} exited ${result.exitCode}\n${indent(result.output)}`);
  }
  for (const finding of output?.rules?.findings ?? []) {
    if (finding.mode === "block") console.log(`  rule ${finding.rule}: ${finding.path}${finding.line ? `:${finding.line}` : ""}, ${finding.reason}`);
  }
  for (const t of output?.failingTests ?? []) console.log(`  failing test ${t.gate}: ${t.test}${t.message ? `: ${t.message}` : ""}`);
  for (const finding of output?.blocking ?? []) console.log(`  blocking: ${finding}`);
  if (output?.question) console.log(`  question: ${output.question}`);
}

const heading = (group: { [k: string]: string }) =>
  Object.entries(group).map(([k, v]) => `${k}=${k === "commit" ? shortVersion(v) : v}`).join(" ") || "all";

async function statsCommand(conveyor: Engine) {
  const by = (flags.by ?? "workflow").split(",") as Group[];
  const unknown = by.filter((k) => !GROUPS.includes(k));
  if (unknown.length) throw new Error(`--by takes ${GROUPS.join(", ")}; not ${unknown.join(", ")}`);
  const filter = {
    ...(flags.since && { since: parseSince(flags.since) }),
    ...(flags.project && { project: flags.project }),
    ...(flags.workflow && { workflow: flags.workflow }),
    ...(flags.run && { run: flags.run }),
  };
  if (flags.compare) {
    const [second] = positionals.slice(1);
    if (!second) throw new Error("--compare takes two versions: commits, or a plain folder's saved ids");
    const result = await compare(conveyor.store, flags.compare, second, by, filter, { root, data: conveyor.dataDir });
    if (flags.json) return print(result);
    console.log(`A = ${shortVersion(result.a)}  B = ${shortVersion(result.b)}`);
    if (result.files) console.log(`\nfiles that differ\n${result.files.map((f) => `  ${f}`).join("\n") || "  none"}`);
    for (const [title, rows] of [["runs", result.runs], ["steps", result.steps]] as const) {
      console.log(`\n${title}`);
      for (const row of rows) {
        console.log(`  ${heading(row.group)}`);
        const a = row.a as Record<string, number | null> | null;
        const b = row.b as Record<string, number | null> | null;
        for (const name of Object.keys((a ?? b)!)) {
          console.log(`    ${name.padEnd(20)} ${formatMetric(name, a?.[name] ?? null).padStart(10)} ${formatMetric(name, b?.[name] ?? null).padStart(10)}`);
        }
      }
    }
    return;
  }
  const result = await stats(conveyor.store, by, filter);
  if (flags.json) return print(result);
  for (const [title, rows] of [["runs", result.runs], ["steps", result.steps]] as const) {
    console.log(title);
    for (const row of rows) {
      console.log(`  ${heading(row.group)}`);
      for (const [name, value] of Object.entries(row.metrics)) console.log(`    ${name.padEnd(20)} ${formatMetric(name, value)}`);
    }
  }
}

async function benchCommand(sub: string | undefined, a: string | undefined, b: string | undefined): Promise<number> {
  // Results cost money to make, so they live in one lasting folder that a task ending, a reinstall or a new version
  // never removes, and CONVEYOR_HOME never moves; what can be fetched again goes to the cache. Only --data moves both.
  const { data, scratch } = flags.data ? { data: join(dataDir, "bench"), scratch: join(dataDir, "bench") } : lastingPlaces();
  if (!flags.data) await keepReadme(data);
  if (sub === "list") {
    for (const c of await loadCases(root)) {
      console.log(`${c.id.padEnd(22)} ${c.ticket.id}  expects ${c.expect.state.padEnd(12)} ${c.kind}`);
      if (c.source) console.log(`${"".padEnd(22)} journal run ${c.source.run}, base ${c.base.slice(0, 12)}, delivered as ${c.source.solution.slice(0, 12)}`);
    }
    return 0;
  }
  if (sub === "real-starts") {
    const only = flags.case?.split(",").map((id) => id.trim()).filter(Boolean);
    const written = await writeRealStarts({ factory: root, journal: flags.journal ?? join(serviceData, "journal.sqlite"), ...(only && { cases: only }) });
    console.log(written.length ? `wrote: ${written.join(", ")}\nrun convey bench pin to pin them` : "every real start is as the journal records it");
    return 0;
  }
  if (sub === "pin") {
    const changed = await pinCases(root, join(scratch, "pin"));
    await rm(join(scratch, "pin"), { recursive: true, force: true });
    console.log(changed.length ? `pinned: ${changed.join(", ")}` : "every case is pinned");
    // The starts are pinned on the cases as they are now, so the case pins come first.
    const { changed: pinned, skipped } = await pinStarts({ factory: root, data, scratch, versions: dataDir, executor: executor(), warn, ...(flags.start && { starts: flags.start.split(",").map((x) => x.trim()).filter(Boolean) }) });
    console.log(pinned.length ? `pinned starts: ${pinned.join(", ")}` : skipped.length ? "every start that can be pinned here is pinned" : "every start is pinned");
    if (skipped.length) console.log(`not pinned, they need the Docker executor: ${skipped.join(", ")}`);
    return 0;
  }
  if (sub === "compare") {
    if (!a || !b) throw new Error("bench compare takes two variants: a definitions commit, or <commit>+<role>=<model>");
    const result = compareBench(await savedResults(data), a, b);
    if (flags.json) print(result);
    else console.log(formatComparison(result));
    return 0;
  }
  if (sub === "review") return benchReview(data);
  if (sub === "role") return benchRole(data, scratch, a);
  if (sub === "roles") return benchRoles(data, scratch);
  if (sub === "check") {
    const only = flags.case?.split(",").map((id) => id.trim()).filter(Boolean);
    const checked = await checkCases({
      factory: root, data, scratch, versions: dataDir, ...(flags.definitions && { definitions: flags.definitions }), ...(only && { cases: only }), executor: executor(),
      onResult: (r) => { if (!flags.json) console.log(formatChecks([r])); },
    });
    if (flags.json) print(checked);
    return checked.every((r) => r.ok) ? 0 : 1;
  }
  if (sub !== "run") throw new Error("bench takes: list, run, compare, pin, real-starts, review, roles, role, check");
  const trials = Number(flags.trials ?? 3);
  if (!Number.isInteger(trials) || trials < 1) throw new Error("--trials must be 1 or more");
  const stopAt = flags["stop-at-usd"] === undefined ? undefined : Number(flags["stop-at-usd"]);
  if (stopAt !== undefined && !(stopAt > 0)) throw new Error("--stop-at-usd takes a number of dollars above 0");
  const only = flags.case?.split(",").map((id) => id.trim()).filter(Boolean);
  const all = await loadCases(root);
  const unknown = (only ?? []).filter((id) => !all.some((c) => c.id === id));
  if (unknown.length) throw new Error(`no case named ${unknown.join(", ")}; the cases are ${all.map((c) => c.id).join(", ")}`);
  const cases = only ? all.filter((c) => only.includes(c.id)) : all;
  const loaded = await benchDefinitions({ factory: root, versions: dataDir, ...(flags.definitions && { definitions: flags.definitions }) });
  const models = parseModelFlags(flags.model ?? []);
  const { commit } = loaded;
  const most = ceiling(withModels(loaded.definitions, models), cases, trials);
  if (!flags.yes) {
    if (flags.json) print({ ran: false, definitions: commit, models, cases: cases.length, trials, ...most });
    else console.log(`definitions ${commit && shortVersion(commit)}${Object.keys(models).length ? `\nmodels ${Object.entries(models).map(([r, m]) => `${r}=${m}`).join(" ")}` : ""}\n${formatCeiling(most, trials, cases.length)}`);
    return 2;
  }
  let halted: string | null = null;
  const ran = await runBench({
    factory: root, data, scratch, versions: dataDir, trials, ...(flags.definitions && { definitions: flags.definitions }), models, ...(only && { cases: only }),
    agent: new Agents({ mcp, warn, pi: piSettings() }), executor: executor(), warn, ...(stopAt !== undefined && { stopAtUsd: stopAt }),
    onStop: (s) => { if (!flags.json) console.log(`stopped at $${s.spentUsd.toFixed(2)} (limit $${s.stopAtUsd}); not started: ${s.leftOut.map((l) => `${l.case} #${l.trial}`).join(", ")}`); },
    onTrial: (r) => { if (!flags.json) console.log(`${r.case} #${r.trial}: ${r.passed ? "passed" : `failed, ${r.why}`}`); },
    onVoid: (v) => { if (!flags.json) console.log(`${v.id} #${v.trial}: void, ${v.void}`); },
    onHalt: (why) => { halted = why; },
  });
  if (flags.json) print(ran);
  else console.log(`\n${formatTrials(ran)}`);
  if (halted) console.error(`Halted, no further trial started: ${halted}`);
  return halted ? 1 : 0;
}

/** `bench role <role>`: one role from fixed starts. Without --yes it prints the most it could cost; with it, runs the trials not saved and prints each start's passes. */
async function benchRole(data: string, scratch: string, role: string | undefined): Promise<number> {
  if (!role) throw new Error("bench role takes a role, such as implementer");
  const trials = Number(flags.trials ?? 3);
  if (!Number.isInteger(trials) || trials < 1) throw new Error("--trials must be 1 or more");
  const stopAt = flags["stop-at-usd"] === undefined ? undefined : Number(flags["stop-at-usd"]);
  if (stopAt !== undefined && !(stopAt > 0)) throw new Error("--stop-at-usd takes a number of dollars above 0");
  if ((flags.model?.length ?? 0) > 1) throw new Error("bench role measures one model; --model takes one id");
  const model = flags.model?.[0];
  const starts = flags.start?.split(",").map((s) => s.trim()).filter(Boolean);
  const base = { factory: root, data, scratch, versions: dataDir, role, trials, ...(model && { model }), ...(starts && { starts }), ...(flags.definitions && { definitions: flags.definitions }) };
  if (!flags.yes) {
    const plan = await planRole(base);
    if (flags.json) print({ ran: false, definitions: plan.commit, role, model: plan.model, trials, starts: plan.starts, minutes: plan.minutes });
    else {
      console.log([
        `definitions ${shortVersion(plan.commit)}; ${role} on ${plan.model}, ${trials} trials of each start`,
        ...plan.starts.map((s) => `${s.id.padEnd(40)} ${s.missing} to run, up to ${s.minutes} agent minutes`),
        `Most it could take: ${plan.minutes} agent minutes. Saved trials are reused, so a rerun costs less.`,
        "Nothing ran. Run again with --yes to start.",
      ].join("\n"));
    }
    return 2;
  }
  const run = await runRole({
    ...base, ...(stopAt !== undefined && { stopAtUsd: stopAt }), agent: new Agents({ mcp, warn, pi: piSettings() }), executor: executor(), warn,
    onTrial: (t) => { if (!flags.json) console.log(`${t.start} #${t.trial}: ${t.passed ? "passed" : `failed, ${t.why}`}`); },
    onVoid: (v) => { if (!flags.json) console.log(`${v.start} #${v.trial}: void, ${v.void}`); },
    onStop: (s) => console.error(`stopped at $${s.spentUsd.toFixed(2)} (limit $${s.stopAtUsd}); not started: ${s.leftOut.map((l) => `${l.start} #${l.trial}`).join(", ")}`),
  });
  const scored = await roleScores(data, run.commit, role, run.model, await startsFor(root, role, starts));
  if (flags.json) print({ ran: true, definitions: run.commit, role, model: run.model, scored, voided: run.voided, halted: run.halted });
  else console.log(`\n${formatRoleScores(role, run.model, scored, run.voided)}${run.halted ? `\nHalted, no further trial started: ${run.halted}` : ""}`);
  return run.halted ? 1 : 0;
}

/** `bench roles`: the committed suite replayed. Without --yes it prints the most it could cost; with it, runs what is not saved and prints the verdicts. */
async function benchRoles(data: string, scratch: string): Promise<number> {
  const suite = await loadSuite(root);
  const round = flags.round === undefined ? undefined : Number(flags.round);
  const stopAt = flags["stop-at-usd"] === undefined ? undefined : Number(flags["stop-at-usd"]);
  if (stopAt !== undefined && !(stopAt > 0)) throw new Error("--stop-at-usd takes a number of dollars above 0");
  const base = { factory: root, data, scratch, versions: dataDir, suite, ...(flags.definitions && { definitions: flags.definitions }), ...(round !== undefined && { round }) };
  if (!flags.yes) {
    const plan = await planRoleBench(base);
    const cap = stopAt ?? suite.capUsd;
    if (flags.json) {
      print({
        ran: false, definitions: plan.commit, trials: suite.trials, capUsd: cap,
        oneRole: plan.oneRole.map((r) => ({ role: r.role, starts: r.starts, models: r.models, minutes: r.minutes })), noStart: plan.noStart,
        baselineCases: plan.baselineCases, swaps: plan.swaps.map((s) => ({ round: s.round, role: s.role, cases: s.cases, minutes: s.minutes })), minutes: plan.minutes,
      });
    } else console.log(formatRolePlan(plan, suite, cap));
    return 2;
  }
  const report = await runRoleBench({
    ...base, ...(stopAt !== undefined && { stopAtUsd: stopAt }), agent: new Agents({ mcp, warn, pi: piSettings() }), executor: executor(), warn,
    onTrial: (r) => { if (!flags.json) console.log(`${r.case} #${r.trial}: ${r.passed ? "passed" : `failed, ${r.why}`}`); },
    onRoleTrial: (t) => { if (!flags.json) console.log(`${t.role} on ${t.model}, ${t.start} #${t.trial}: ${t.passed ? "passed" : `failed, ${t.why}`}`); },
    onRoleVoid: (v) => { if (!flags.json) console.log(`${v.start} #${v.trial}: void, ${v.void}`); },
    onReview: (t) => { if (!flags.json) console.log(`${t.model} ${t.item} #${t.trial}: ${t.blocking.length} blocking`); },
    onStop: (spent, cap) => console.error(`stopped at $${spent.toFixed(2)} (limit $${cap}) or by a fault that is not the model's; roles not fully measured keep their model`),
  });
  if (flags.json) print(report);
  else console.log(`\n${formatRoleReport(report)}`);
  return 0;
}

/** `bench review`: the labelled diffs through the reviewer prompt. Reviews already saved for the commit and model are scored, never paid for again. */
async function benchReview(data: string): Promise<number> {
  const trials = Number(flags.trials ?? 3);
  if (!Number.isInteger(trials) || trials < 1) throw new Error("--trials must be 1 or more");
  const stopAt = flags["stop-at-usd"] === undefined ? undefined : Number(flags["stop-at-usd"]);
  if (stopAt !== undefined && !(stopAt > 0)) throw new Error("--stop-at-usd takes a number of dollars above 0");
  const { definitions, commit } = await benchDefinitions({ factory: root, versions: dataDir, save: flags.yes === true, ...(flags.definitions && { definitions: flags.definitions }) });
  if (!commit) throw new Error("a review bench needs definitions at a commit; the results are kept under it");
  const models = (flags.model?.length ? flags.model : [reviewStep(definitions).model]).flatMap((m) => m.split(",")).map((m) => m.trim()).filter(Boolean);
  if (!models.length || models.some((m) => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(m))) throw new Error("--model takes model names such as claude-opus-5-5, separated by commas");
  const set = loadReviewSet(reviewSetDir(root));
  const only = flags.item?.split(",").map((id) => id.trim()).filter(Boolean);
  const unknown = (only ?? []).filter((id) => !set.items.some((i) => i.id === id));
  if (unknown.length) throw new Error(`no scored diff named ${unknown.join(", ")}`);
  const items = only ? set.items.filter((i) => only.includes(i.id)) : set.items;
  if (!items.length) throw new Error(`there are no labelled diffs to review in ${reviewSetDir(root)}`);
  const input = { data, commit, items, models, trials };
  const pending = (await pendingReviews(input)).length;
  let halted: string | null = null;
  if (flags.yes && pending) {
    const run = await runReviewBench({
      ...input, definitions, ...(stopAt !== undefined && { stopAtUsd: stopAt }),
      onReview: (t) => { if (!flags.json) console.log(`${t.model} ${t.item} #${t.trial}: ${t.blocking.length} blocking, $${t.costUsd.toFixed(4)}, ${(t.durationMs / 1000).toFixed(1)}s`); },
      onFailure: (id, model, error) => console.error(`${model} ${id}: ${error.message}`),
    });
    if (run.stopped) console.error(`stopped at $${run.stopped.spentUsd.toFixed(2)} (limit $${stopAt}); ${run.stopped.leftOut} reviews not started`);
    halted = run.halted;
  }
  const scores = [];
  for (const model of models) scores.push(scoreModel(model, set.items, await savedReviews(data, commit, model)));
  const left = flags.yes ? (await pendingReviews(input)).length : pending;
  if (flags.json) print({ definitions: commit, models, trials, pending: left, dropped: set.dropped, scores });
  else {
    console.log(`definitions ${shortVersion(commit)}; ${describePlan(items, left)}\n\n${formatScores(scores, set.dropped)}`);
    if (left && !flags.yes) console.log("\nNothing ran. Run again with --yes to run the missing reviews; they spend the model's allowance.");
  }
  if (halted) {
    console.error(`Halted, no further review started: ${halted}`);
    return 1;
  }
  return left && !flags.yes ? 2 : 0;
}

const retention = () => {
  const age = (name: "workspaces" | "artifacts" | "images", fallback: string) => {
    const ms = durationMs(flags[name] ?? fallback);
    if (ms === null) throw new Error(`--${name} takes a span such as 14d or 36h`);
    return ms;
  };
  return { workspacesMs: age("workspaces", "14d"), artifactsMs: age("artifacts", "90d"), imagesMs: age("images", "30d") };
};

const stopLimitMs = () => {
  const seconds = Number(flags["stop-seconds"] ?? 60);
  if (!Number.isInteger(seconds) || seconds < 1) throw new Error("--stop-seconds must be 1 or more");
  return seconds * 1000;
};

/** The journal is copied before the first start of a different version of Conveyor. */
async function backupBeforeUpgrade(): Promise<void> {
  const file = join(dataDir, "engine-version");
  const previous = existsSync(file) ? readFileSync(file, "utf8").trim() : null;
  if (previous && previous !== VERSION && existsSync(join(dataDir, "journal.sqlite"))) {
    const store = new SqliteJournal(join(dataDir, "journal.sqlite"));
    const copy = join(dataDir, "backups", `journal-${previous}-to-${VERSION}-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`);
    await store.backup(copy);
    await store.close();
    console.log(`journal backed up before the upgrade from ${previous} to ${VERSION}: ${copy}`);
  }
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(file, `${VERSION}\n`);
}

const realPath = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/**
 * Writes the `writing-tickets` skill of the version this is, when this is the installed service of the default name
 * running one of its copies. Null otherwise. The new version writes it, since `upgrade` runs the old code.
 */
function serviceSkill(): string | null {
  const copy = realPath(fileURLToPath(new URL("../../..", import.meta.url)));
  const data = realPath(dataDir);
  if (data !== realPath(service.dataDirectory(service.defaultName())) || service.readState(dataDir) === null) return null;
  if (!copy.startsWith(join(data, "versions") + sep)) return null;
  return installSkill(join(copy, "skills", "writing-tickets"));
}

/** `convey tickets migrate`: a dry run unless --apply, which backs up the journal first. Holds the factory's lock throughout. */
async function ticketsMigrate(): Promise<number> {
  const release = acquire(lockPath(root), root, dataDir);
  const store = new SqliteJournal(join(dataDir, "journal.sqlite"));
  try {
    const { definitions } = await loadDefinitions(root, source);
    const options = { apply: flags.apply === true, rollback: flags.rollback === true };
    const plan = await migrateTickets(store, definitions.projects, { rollback: options.rollback });
    const runs = (n: number) => `${n} run${n === 1 ? "" : "s"}`;
    for (const line of plan.lines) console.log(line);
    if (!options.apply) {
      console.log(`dry run: ${runs(plan.changes.length)} would ${options.rollback ? "get their old ids back" : "be renamed"}; --apply does it`);
      return 0;
    }
    const copy = join(dataDir, "backups", `journal-before-ticket-${options.rollback ? "rollback" : "migration"}-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`);
    await store.backup(copy);
    console.log(`journal backed up: ${copy}`);
    const done = await migrateTickets(store, definitions.projects, options);
    console.log(`${runs(done.changes.length)} ${options.rollback ? "got their old ids back" : "renamed"}`);
    return 0;
  } finally {
    await store.close();
    release();
  }
}

function portFlag(): number | undefined {
  if (flags.port === undefined) return undefined;
  const port = Number(flags.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be a port number");
  return port;
}

async function serveCommand(): Promise<void> {
  const server = await import("@conveyor/mcp-server");
  if (flags.stdio) {
    if (flags.port !== undefined) throw new Error("--port does not go with --stdio");
    if (flags["allow-host"] !== undefined) throw new Error("--allow-host does not go with --stdio");
    if (flags.demo) throw new Error("--demo does not go with --stdio");
  }
  const allowHost = flags.stdio ? null : parseAllowHost(flags["allow-host"] ?? namedEnv("ALLOW_HOST"));
  // Only one process polls a factory: a second would start a second run of every ticket. The copy the unit names is
  // held too, so the health check and status of an older `convey` find this process.
  const releaseRoot = flags.stdio ? () => {} : acquire(lockPath(root), root, dataDir);
  let releaseAlias = () => {};
  // A plain folder is reloaded when it changes; while it does not validate, the last good version stays in use.
  let flush = () => {};
  const factory = flags.stdio || !watchesFolder(root) ? null : new LastGood({
    root, dataDir, check: (definitions) => mcp.check(Object.values(definitions.mcp), definitions.lock),
    onProblem: (problem) => {
      warn(problem ? `factory: does not validate, using ${problem.using}: ${problem.errors.join("; ")}` : "factory: valid again");
      flush();
    },
  });
  const current = factory ? () => factory.current() : undefined;
  try {
    if (serving?.alias) releaseAlias = holdFactory(lockPath(serving.alias), serving.alias, dataDir);
    if (serving?.filled) {
      // A first fill this version cannot load fails the start, so the switch goes back, and the next try fills again.
      const { definitions } = await loadDefinitions(root);
      const errors = [...validate(definitions), ...(await mcp.check(Object.values(definitions.mcp), definitions.lock))];
      if (errors.length) throw new ValidationError(errors);
    }
    // A broken folder with no last good version fails the start.
    await factory?.current();
  } catch (error) {
    releaseAlias();
    releaseRoot();
    if (serving?.filled) discardUnconfirmed(root);
    throw error;
  }
  const release = () => {
    releaseAlias();
    releaseRoot();
  };
  // A first fill that has run for a minute is kept from now on.
  if (serving?.filled) setTimeout(() => confirmFill(root), 60_000).unref();
  await backupBeforeUpgrade();
  if (!flags.stdio) {
    // A skill that cannot be written never stops the service.
    try {
      const line = serviceSkill();
      if (line) console.log(line);
    } catch (error) {
      warn(`skill: ${(error as Error).message.split("\n")[0]}`);
    }
  }
  const conveyor = engine();
  const served = server.conveyor({
    engine: conveyor, root, concurrency: concurrency(), ...(dailyCap() !== undefined && { dailyCapUsd: dailyCap()! }),
    check: (definitions) => mcp.check(Object.values(definitions.mcp), definitions.lock), ...(current && { current }),
  });
  // A server that was killed may have left containers; they go now, not at the first run.
  await served.engine.start();
  if (flags.stdio) return server.serveOverStdio(served);
  const port = portFlag() ?? 4680;
  const given = secret("mcp-token");
  const path = join(dataDir, "mcp-token");
  const token = given || (await server.bearerToken(path));
  // The Ask agent only reads, and always runs in a container of its own.
  const ask = askService({
    source: {
      store: new SqliteJournal(join(dataDir, "journal.sqlite"), Date.now, { readOnly: true }),
      artifacts: new Artifacts(dataDir), dataDir, root, ...(current && { definitions: current }), ...(dailyCap() !== undefined && { dailyCapUsd: dailyCap()! }),
    },
    sandbox: docker(), warn, ...(allowHost && { allowHost }),
  });
  await ask.start();
  let intake: Intake | null = null;
  const view = viewHandler({
    dataDir, factory: root, gitlabUrl: gitlabServer, ...(allowHost && { allowHost }), demo: flags.demo === true, ...(current && { definitions: current }),
    // The intake starts after the page does, and holds who may approve what.
    approvals: {
      offer: async (runId, identity) => intake?.pageOffer(runId, identity) ?? null,
      approve: async (runId, plan, identity) => intake ? intake.approveFromPage(runId, plan, identity) : { refused: 409, reason: "Conveyor is not watching tickets." },
    },
  });
  const listening = await server.serveOverHttp(served, {
    token, port, ...(allowHost && { allowHost }), other: (request, response) => void (ask.owns(request.url ?? "") ? ask.handle(request, response) : view(request, response)),
  });
  const url = `http://127.0.0.1:${(listening.address() as { port: number }).port}/`;
  console.log(`runs: ${url}`);
  console.log(`mcp: ${url}mcp`);
  const loaded = Object.keys(service.CREDENTIALS).filter((name) => fromFile(name));
  if (loaded.length) console.log(`credentials: ${loaded.join(", ")}`);
  console.log(`bearer token: ${given ? "from the environment or a credential" : path}`);
  console.log(`factory: ${serving?.filled ? `${root}, filled now; it is never overwritten` : root}`);
  if (allowHost) console.log(`the web page also answers to: https://${allowHost}`);
  if (flags.demo) console.log("demo: the page shows made-up tickets; the intake and unfinished runs are not started");
  // The owner's phone hears of the runs this process drives, when notify.json is beside the credentials folder.
  const notify = readNotifySettings(flags.credentials, warn);
  if (notify) {
    console.log("notify: on");
    watchRuns(conveyor.store, {
      warn,
      send: (message) => sendNotification(notify, message, warn),
      facts: async (runId) => {
        const manifest = await conveyor.manifest(runId);
        const source = tracked(manifest.ticket.id, (await conveyor.bundle(runId)).project);
        return {
          project: manifest.project, ticket: manifest.ticket.id, title: manifest.ticket.title, workflow: manifest.workflow,
          issueUrl: issueLink(source, gitlabServer), polled: source !== null && !flags.demo,
        };
      },
    });
  }

  let diskBytes: number | null = null;
  let polls: PollHealth[] = [];
  let tokenHealth: TokenHealth | undefined;
  flush = () => {
    const problem: FactoryProblem | null = factory?.problem() ?? null;
    writeHealth(dataDir, { pid: process.pid, writtenAt: Date.now(), polls, diskBytes, ...(tokenHealth && { gitlabToken: tokenHealth }), ...(problem && { factory: problem }) });
  };
  const measure = () => { diskBytes = diskUsed(dataDir); flush(); };
  measure();
  const timers = [setInterval(measure, 5 * 60_000)];

  // The first signal stops gracefully; a second is the executor's own, which removes containers and exits.
  const hard = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (stopping) return void hard[signal].forEach((listener) => listener(signal));
      stopping = true;
      console.log(`${signal}: stopping; no new steps, steps under way may finish for ${stopLimitMs() / 1000}s`);
      timers.forEach(clearInterval);
      void (async () => {
        await ask.close();
        await intake?.stop();
        await conveyor.stop(stopLimitMs());
        listening.close();
        // A first fill stopped before it was confirmed is filled again at the next start.
        if (serving?.filled) discardUnconfirmed(root);
        release();
        console.log("stopped");
        process.exit(0);
      })();
    });
    // Only now: Node drops a signal it has received and not yet delivered when its last listener goes.
    for (const listener of hard[signal]) process.removeListener(signal, listener);
  }

  // Every run that has not ended goes on: those a tracker started, those MCP started, those a person started.
  const store = conveyor.store;
  for (const run of flags.demo ? [] : await store.runs()) {
    if (run.finishedAt !== null) continue;
    const project = (await conveyor.bundle(run.runId)).project;
    if (stopping) return;
    if (leftForAnother(signIn(project, credentials))) {
      warn(`${run.runId} is left for a process that has the tracker's token`);
      continue;
    }
    served.scheduler.submit(run.runId);
  }

  // In demo mode nothing real starts: no intake, and no unfinished run goes on.
  if (!flags.demo && !stopping) intake = poll(served, (health) => { polls = health; flush(); }, current);
  if (stopping) return;

  if (gitlabToken && !flags.demo) {
    // Only a token the service was given as a credential can be renewed: there is a file to keep the new one in.
    const kept = flags.credentials && fromFile("gitlab-token") ? service.credentialStore("gitlab-token", resolve(flags.credentials)) : null;
    const watch = new TokenWatch({
      server: gitlabServer, current: () => gitlabLive, adopt: (token) => void (gitlabLive = token),
      store: kept ?? { check: async () => { throw new Error("the token is not a credential of this service, so it cannot be stored"); }, write: async () => {}, read: async () => gitlabLive },
    });
    const look = async () => {
      tokenHealth = await watch.check();
      if (tokenHealth.renewal || tokenHealth.error) console.log(`gitlab token: ${[tokenHealth.renewal, tokenHealth.error].filter(Boolean).join("; ")}`);
      flush();
    };
    void look();
    timers.push(setInterval(() => void look(), 3_600_000));
  }

  const daily = async () => {
    try {
      const done = await cleanUp({ store, dataDir, retention: retention(), ...(flags.executor !== "local" && namedEnv("EXECUTOR") !== "local" && { images: conveyorImages }) });
      const count = done.workspaces.length + done.artifacts.length + done.images.length;
      if (count) console.log(`cleaned ${done.workspaces.length} workspaces, ${done.artifacts.length} runs' files, ${done.images.length} images`);
    } catch (error) {
      warn(`the daily cleanup failed: ${(error as Error).message}`);
    }
  };
  setTimeout(() => void daily(), 60_000).unref();
  timers.push(setInterval(() => void daily(), 24 * 3_600_000));
}

/**
 * Watches the GitHub and GitLab projects of the current definitions that it has a token for. It reads them again at
 * every poll, so a project added later is watched, and warned about once when it cannot be.
 */
function poll(served: { engine: Engine; scheduler: Scheduler }, onHealth: (health: PollHealth[]) => void, current?: () => Promise<Loaded>): Intake {
  const told = new Set<string>();
  const once = (key: string, say: () => void) => {
    if (!told.has(key)) told.add(key), say();
  };
  const intake = new Intake({
    engine: served.engine,
    scheduler: served.scheduler,
    root,
    ...(current && { definitions: current }),
    tracker: (project) => {
      const where = signIn(project, credentials);
      if (where.hosted && !where.tracker && !project.paused) once(`unwatched ${project.id} ${where.reason}`, () => warn(`no intake for ${project.id}: ${where.reason}`));
      if (!where.tracker) return null;
      const tickets = where.ticketRepository !== where.repository ? ` (tickets in ${where.ticketRepository})` : "";
      once(`watched ${project.id} ${where.repository}${tickets} ${where.label}`, () => console.log(`intake: ${where.repository}${tickets}, label ${where.label}`));
      return { source: where.tracker.tickets(), forge: where.tracker.forge(), label: where.tracker.label };
    },
    owns: (id, project) => projectTicketNumber(id, project) !== null,
    onHealth,
    warn,
  });
  intake.start();
  return intake;
}

/** The service as a person asks about it: who holds the lock, each poll, the queue and the disk. */
async function statusCommand(): Promise<number> {
  const installed = service.readState(dataDir);
  const where = installed ? installed.factory ?? service.versionDirectory(dataDir, installed.current) : root;
  const holder = existsSync(where) ? factoryHolder(where) : null;
  const health = readHealth(dataDir);
  const journal = join(dataDir, "journal.sqlite");
  const counts = existsSync(journal) ? await queue(new SqliteJournal(journal, Date.now, { readOnly: true })) : { queued: 0, running: 0, waiting: 0 };
  console.log(holder ? `serving: pid ${holder.pid} since ${new Date(holder.since).toISOString()}, data ${holder.data}` : "serving: no process holds the factory's lock");
  for (const line of await service.versionLines(dataDir)) console.log(line);
  console.log(healthLine(counts, health && holder ? { ...health, diskBytes: diskUsed(dataDir) } : health, Date.now()));
  for (const p of health?.polls ?? []) {
    if (p.lastError) console.log(`  ${p.project}: last error: ${p.lastError}${p.nextPollAt ? ` (next try ${new Date(p.nextPollAt).toISOString()})` : ""}`);
  }
  for (const error of health?.factory?.errors ?? []) console.log(`  factory: ${error}`);
  return holder ? 0 : 3;
}

async function cleanCommand(): Promise<void> {
  const journal = join(dataDir, "journal.sqlite");
  if (!existsSync(journal)) return void console.log("nothing to clean: there is no journal");
  const store = new SqliteJournal(journal);
  try {
    const dry = flags["dry-run"] === true;
    const done = await cleanUp({ store, dataDir, retention: retention(), dryRun: dry, ...(flags.executor !== "local" && namedEnv("EXECUTOR") !== "local" && { images: conveyorImages }) });
    const verb = dry ? "would remove" : "removed";
    console.log(`${verb} workspaces of ${done.workspaces.length} runs, all files of ${done.artifacts.length} runs, ${done.images.length} images`);
    for (const id of [...done.workspaces, ...done.artifacts, ...done.images]) console.log(`  ${id}`);
  } finally {
    await store.close();
  }
}

/** `service credential gitlab-token --renew`: rotates the stored token with itself and keeps the new one. */
async function renewCredential(name: string, credential: service.CredentialName, credentials: string, settings: service.ServiceFlags): Promise<number> {
  if (credential !== "gitlab-token") throw new Error("only gitlab-token can be renewed by itself");
  const store = service.credentialStore(credential, credentials);
  if (!existsSync(join(credentials, "gitlab-token.cred"))) throw new Error("there is no gitlab-token credential to renew: store one first");
  let held = await store.read();
  const renewed = await renewToken({ server: gitlabServer, current: () => held, adopt: (token) => void (held = token), store });
  if (!renewed.written) throw new Error(`GitLab rotated the token, but the new one could not be stored (${renewed.error}); the old one no longer works. Create a new token by hand and store it`);
  console.log(`gitlab-token: renewed${renewed.expiresAt ? `, expires ${renewed.expiresAt}` : ""}`);
  if ((await service.unitActive(name))) {
    // The running process holds the old token, which GitLab has ended.
    await service.restart(name);
    console.log(`${name}.service restarted to use it`);
  } else if (existsSync(join(service.unitDirectory(), `${name}.service`))) await service.refreshUnit(settings);
  return 0;
}

async function serviceCommand(action: string | undefined, argument: string | undefined): Promise<number> {
  const name = service.serviceName(flags.name ?? service.defaultName());
  const credentials = resolve(flags.credentials ?? service.credentialsDirectory(name));
  const settings = (): service.ServiceFlags => ({
    name, ...(flags.factory && { factory: root }), data: dataDir, credentials, stopSeconds: stopLimitMs() / 1000,
    executor: (flags.executor ?? "docker") as "docker" | "local", start: !flags["no-start"],
    retention: (["workspaces", "artifacts", "images"] as const).flatMap((k) => (flags[k] ? [`--${k}`, flags[k]!] : [])),
    ...(flags.port !== undefined && { port: portFlag()! }),
    ...(flags.concurrency !== undefined && { concurrency: concurrency() }),
    ...(flags["allow-host"] !== undefined && { allowHost: parseAllowHost(flags["allow-host"])! }),
  });
  const say = (line: string) => console.error(line);
  const report = ({ ok, lines }: { ok: boolean; lines: string[] }) => {
    for (const line of lines) console.log(line);
    return ok ? 0 : 1;
  };
  switch (action) {
    case "install": {
      // The checkout this command runs from, unless another is named: the copy is made from it.
      const source = resolve(flags.source ?? fileURLToPath(new URL("../../..", import.meta.url)));
      const top = await service.worktreeAround(source);
      for (const line of await service.install(settings(), { source: top ?? source, ...(flags.commit && { commit: flags.commit }), force: flags.force === true, moveExisting: flags["move-existing"] === true }, say)) console.log(line);
      return 0;
    }
    case "upgrade": return report(await service.upgrade(settings(), flags.to, flags.source && resolve(flags.source), say));
    case "rollback": return report(await service.rollback(settings(), say));
    case "uninstall": for (const line of await service.uninstall(name, credentials, flags["purge-credentials"] === true, dataDir)) console.log(line); return 0;
    case "status": for (const line of await service.status(name, credentials, dataDir)) console.log(line); return 0;
    case "logs": return service.logs(name, flags.follow === true, Number(flags.lines ?? 100));
    case "credential": {
      if (!argument || !service.isCredential(argument)) throw new Error(`service credential takes one of: ${Object.keys(service.CREDENTIALS).join(", ")}`);
      if (flags.renew) return renewCredential(name, argument, credentials, settings());
      if (process.stdin.isTTY) throw new Error("the value is read from stdin: pipe it in, for example from a password manager");
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      const file = await service.storeCredential(argument, Buffer.concat(chunks).toString("utf8"), credentials);
      console.log(`${argument}: encrypted to ${file}`);
      // The unit names the credentials present, so it is written again to name this one.
      if (existsSync(join(service.unitDirectory(), `${name}.service`))) {
        await service.refreshUnit(settings());
        console.log(`the unit now loads it; restart to use it: systemctl --user restart ${name}.service`);
      }
      return 0;
    }
    default:
      throw new Error("service takes: install, upgrade, rollback, uninstall, status, logs, credential <name>");
  }
}

/** `github connect`: registers Conveyor's GitHub App and keeps its id and key as the service's encrypted credentials. */
async function githubCommand(action: string | undefined): Promise<number> {
  if (action !== "connect") throw new Error("github takes: connect");
  const name = service.serviceName(flags.name ?? service.defaultName());
  const credentials = resolve(flags.credentials ?? service.credentialsDirectory(name));
  const made = await connect({
    show: (url) => console.log(`open this address in your browser, signed in to GitHub: ${url}`),
    store: async (credential, value) => void (await service.storeCredential(credential, value, credentials)),
    ...(flags["app-name"] && { name: flags["app-name"] }),
    ...(flags.organization && { organization: flags.organization }),
  });
  console.log(`registered ${made.slug}; its id and key are kept as encrypted credentials`);
  console.log(`install it on the repositories to watch: ${made.install}`);
  console.log(`then load the credentials: convey service install, and restart ${name}.service`);
  return 0;
}

async function main(): Promise<number> {
  const [command, first, second, third] = positionals;
  if (flags.help || !command) {
    console.log(USAGE);
    return command ? 0 : 1;
  }
  switch (command) {
    case "validate": {
      const { definitions, commit } = await loadDefinitions(root, source);
      const errors = [...validate(definitions), ...(await mcp.check(Object.values(definitions.mcp), definitions.lock))];
      if (errors.length) throw new ValidationError(errors);
      console.log(`valid: ${Object.keys(definitions.workflows).length} workflows, ${Object.keys(definitions.projects).length} projects at ${commit ? shortVersion(commit) : "the working files"}`);
      return 0;
    }
    case "mcp": {
      if (first !== "lock") throw new Error("mcp takes: lock");
      const { servers, tools } = await writeLock(root);
      const plain = isPlainFactory(root);
      console.log(`${relative(root, join(factoryFolder(root), "mcp.lock.json"))}: ${tools} tools of ${servers} servers${plain ? "" : "; commit it"}`);
      return 0;
    }
    case "export": {
      const { definitions } = await loadDefinitions(root, source);
      const errors = validate(definitions);
      if (errors.length) throw new ValidationError(errors);
      if (!first) return print(definitions), 0;
      if (flags.project && !byEitherName(definitions.projects, flags.project)) throw new Error(`project "${flags.project}" does not exist`);
      const flow = flags.project ? workflowOf(definitions, flags.project, first) : definitions.workflows[first];
      if (!flow) throw new Error(`workflow "${first}" does not exist`);
      return print(flow), 0;
    }
    case "run": {
      const conveyor = engine();
      if (flags.resume) return drain(conveyor);
      if (!flags.project || !flags.ticket) throw new Error("run takes --project and --ticket, or --resume");
      const tickets = await Promise.all(flags.ticket.map(async (path) => parseTicket(JSON.parse(await readFile(path, "utf8")))));
      const loaded = await loadDefinitions(root, source);
      const graph = flags.graph ? (JSON.parse(await readFile(flags.graph, "utf8")) as Workflow) : undefined;
      const runs: string[] = [];
      for (const ticket of tickets) {
        runs.push(await conveyor.createRun({ loaded, root, project: flags.project, ticket, ...(graph && { graph }) }));
      }
      return drain(conveyor, runs);
    }
    case "replay": {
      if (!first) throw new Error("replay takes a run id");
      let definitions;
      if (flags.definitions || flags.dirty) {
        const commit = flags.definitions;
        definitions = (await loadDefinitions(root, { ...(commit ? { commit } : { dirty: true }), data: dataDir })).definitions;
        const errors = validate(definitions);
        if (errors.length) throw new ValidationError(errors);
      }
      const result = await replay(engine(), first, definitions);
      if (!result.difference) {
        console.log(`${first}: the same, ${result.executions} step executions, none executed`);
        return 0;
      }
      const { execution, reason, changed } = result.difference;
      console.log(`${first}: differs at execution ${execution}: ${reason}${changed.length ? ` (${changed.join(", ")})` : ""}`);
      if (result.recordedByAnother) {
        const { commit } = result.recordedByAnother;
        console.log(`${first}: compared with its own recorded definitions, so Conveyor itself has changed since; replaying it needs the version that recorded it${commit ? ` (its definitions are from commit ${commit})` : ""}`);
      }
      return 1;
    }
    case "project": {
      if (editsService && !existsSync(root)) throw new Error(`the installed service's factory ${root} does not exist yet: it is filled at the service's first start or upgrade (or name one with --factory)`);
      if (first === "setup" && second) {
        if (!flags.repo) throw new Error("project setup <id> --repo <path>");
        const done = await setupProject({ root, id: second, repo: flags.repo,
          ...(flags.environment && { environment: flags.environment }), ...(flags.branch && { branch: flags.branch }) });
        for (const path of done.written) console.log(`copied ${path}`);
        for (const path of done.kept) console.log(`kept ${path} (exists; not overwritten)`);
        for (const line of done.skipped) console.log(`not copied ${line}`);
        const { definitions } = await loadDefinitions(root, { dirty: true });
        const errors = validate(definitions);
        for (const error of errors) console.error(`error: ${error}`);
        if (errors.length) return 1;
        console.log(done.plain ? "next: edit the gates" : "next: edit the gates, then commit factory/");
        return 0;
      }
      if (first !== "check" || !second) throw new Error("project check <id> | project setup <id> --repo <path>");
      const { definitions } = await loadDefinitions(root, source);
      const errors = validate(definitions);
      if (errors.length) throw new ValidationError(errors);
      const found = byEitherName(definitions.projects, second);
      if (!found) throw new Error(`project "${second}" does not exist`);
      const project = { ...found, repo: repoPath(root, dataDir, found.repo) };
      await updateCopy(project);
      const access = signIn(project, credentials);
      const reader = mergedBasesReader(access);
      const report = await checkProject({
        ...("read" in reader && { mergedBases: () => reader.read(MERGED_LOOKED_AT) }),
        executor: executor(), project, environment: byEitherName(definitions.environments, project.environment)!,
        dir: join(dataDir, "checks"), id: `check-${Date.now().toString(36)}`, log: (line) => console.error(line),
        gateMs: gateLimitMs(definitions, found),
      });
      if ("skipped" in reader && access.hosted) report.warnings.push(`merged bases not looked at: ${reader.skipped}`);
      if (flags.json) print(report);
      else console.log(formatCheck(report));
      return report.ready ? 0 : 1;
    }
    case "serve":
      await serveCommand();
      return 0;
    case "bench":
      return benchCommand(first, second, third);
    case "status":
      return statusCommand();
    case "clean":
      await cleanCommand();
      return 0;
    case "service":
      return serviceCommand(first, second);
    case "github":
      return githubCommand(first);
    case "stats":
      await statsCommand(engine());
      return 0;
    case "tickets":
      if (first !== "migrate") throw new Error("tickets takes: migrate");
      return ticketsMigrate();
    case "gate": {
      const conveyor = engine();
      if (first === "list") {
        for (const run of await conveyor.store.runs()) {
          const gate = run.finishedAt === null ? standing(await conveyor.store.events(run.runId)).gate : null;
          if (gate) console.log(`${gate.runId}  ${gate.step}  [${gate.choices.join("|")}]  ${gate.question}`);
        }
        return 0;
      }
      if (first !== "answer" || !second || !third || !flags.choice) throw new Error("gate answer <run> <step> --choice <value>");
      const run = await conveyor.store.run(second);
      // As the other routes do, the project as committed now; a broken checkout allows nothing extra.
      const project = run ? await loadDefinitions(root).then((l) => byEitherName(l.definitions.projects, run.project), () => undefined) : undefined;
      const result = await answerWaiting(conveyor, { runId: second, step: third, choice: flags.choice, words: flags.comment ?? "", project });
      if (result.outcome === "taken") throw result.error;
      if (result.allowed.length) console.log(`${second}: approving the plan allows ${result.allowed.join(", ")}`);
      // Without the token this process could not deliver: the one polling goes on with the run.
      const answered = (await conveyor.bundle(second)).project;
      if (leftForAnother(signIn(answered, credentials))) {
        console.log(`${second}: answered; the process polling the tracker goes on with it`);
        return 0;
      }
      return drain(conveyor, [second]);
    }
    case "link":
    case "unlink":
    case "links": {
      const store = new SqliteJournal(join(dataDir, "journal.sqlite"));
      try {
        const line = (l: Link, end = "") => console.log(`${l.blocked.ticket} ${end === "removed" ? "no longer waits" : "waits"} for ${l.blocker.ticket}${end === "already" ? " (already)" : ""}`);
        if (command === "links") {
          for (const l of openLinks(await store.events(LINKS_RUN))) line(l);
          return 0;
        }
        if (!first || !flags.after?.length) throw new Error(`${command} <ticket> --after <ticket>...`);
        const { definitions } = await loadDefinitions(root);
        if (command === "unlink") {
          for (const l of await removeLinks(store, definitions, first, flags.after)) line(l, "removed");
          return 0;
        }
        const { added, already } = await addLinks(store, definitions, first, flags.after, "cli");
        for (const l of added) line(l);
        for (const l of already) line(l, "already");
        if (added.length && await underWay(store, added[0]!.blocked)) console.log(UNDER_WAY_NOTE);
        return 0;
      } finally {
        await store.close();
      }
    }
    case "retry": {
      if (!first) throw new Error("retry takes a run id");
      const conveyor = engine();
      const { keep, from, continues } = await conveyor.retry(first, flags.from ? { from: flags.from } : {});
      console.log(`retry ${first}: goes on from ${from ? `"${from}"` : "the end"}${continues ? ", with the files it left when it reached its limit" : ""}, reusing ${keep} finished step${keep === 1 ? "" : "s"}`);
      return drain(conveyor, [first]);
    }
    case "cancel": {
      if (!first) throw new Error("cancel takes a run id");
      const conveyor = engine();
      const state = await conveyor.cancel(first);
      console.log(state === "running" ? `${first}: asked to stop` : `${first}: ${state}`);
      if (state === "failed" || state === "needs_person") await printDiagnosis(conveyor, first);
      return 0;
    }
    default:
      throw new Error(`unknown command "${command}"\n${USAGE}`);
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
