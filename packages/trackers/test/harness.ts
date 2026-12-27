// The played trackers, in the same terms for both: a repository on disk served by the played host, an issue
// labelled conveyor:ready, people who write on it, and Conveyor's intake polling it with the played model.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after } from "node:test";
import { addLinks, Engine, holdCause, LINKS_RUN, loadDefinitions, openLinks, waitsFor, Scheduler, SqliteJournal, type Executor, type Project, type RunRow } from "@conveyor/kernel";
import { GitHubForge, GitHubTickets, GitLabForge, GitLabTickets, Intake, TicketDeliverer } from "@conveyor/trackers";
import { standIn as github } from "./github-stand-in.ts";
import { standIn as gitlab } from "./gitlab-stand-in.ts";
import { approvers, box, commitAll, configure, git, playedModel, write, type Play } from "./support.ts";

type Login = "alice" | "mallory" | "bob";
const closers: (() => Promise<unknown>)[] = [];
after(async () => void (await Promise.all(closers.map((close) => close()))));

/** One played tracker, in the same terms for both. */
export async function played(kind: "github" | "gitlab", play: Play, approving: string[] | null = ["alice"], approval?: "thumbs-up" | "plain-words", settings?: string, protectedOk?: "typed", extra: { executor?: Executor; repo?: (made: ReturnType<typeof box>) => void; waitMs?: number; project?: { id: string; prefix: string; otherPrefix?: string };
  /** A second, paused project on the same played GitHub, with its own ticket prefix: its tickets are asked about, never taken. */
  second?: { id: string; prefix: string } } = {}) {
  const made = box();
  const projectId = extra.project?.id ?? "pilot";
  if (approving) approvers(made, approving, approval, protectedOk);
  if (settings) configure(made, settings);
  extra.repo?.(made);
  if (extra.project && projectId !== "pilot") {
    const file = join(made.factory, "factory/projects/pilot.ts");
    write(made.factory, { "factory/projects/pilot.ts": readFileSync(file, "utf8").replace('project("pilot"', `project("${projectId}"`) });
    commitAll(made.factory, "chore: rename the project");
  }
  if (extra.second) {
    const { id, prefix } = extra.second;
    const text = readFileSync(join(made.factory, "factory/projects/pilot.ts"), "utf8")
      .replace(/project\("[^"]+", \{/, `project("${id}", {\n  ticketPrefix: "${prefix}",\n  paused: true,`).replace("foundry-pilot", id);
    write(made.factory, { [`factory/projects/${id}.ts`]: text });
    commitAll(made.factory, "chore: add a second project");
  }
  git(made.base, "clone", "--quiet", "--bare", made.repo, join(made.base, "pilot.git"));
  const hosted = kind === "github" ? await github(made.base) : await gitlab(made.base);
  closers.push(hosted.close);
  const model = playedModel(play);
  const journal = join(made.data, "journal.sqlite");
  const prefix = extra.project ? `${extra.project.prefix}-` : kind === "github" ? "GH-" : "GL-";
  const named = extra.project && { prefix: extra.project.prefix, otherPrefix: extra.project.otherPrefix };
  const sources = () => (kind === "github"
    ? { source: new GitHubTickets({ ...(hosted as Awaited<ReturnType<typeof github>>).options, ...named }), forge: new GitHubForge((hosted as Awaited<ReturnType<typeof github>>).options) }
    : { source: new GitLabTickets({ ...(hosted as Awaited<ReturnType<typeof gitlab>>).options, ...named }), forge: new GitLabForge((hosted as Awaited<ReturnType<typeof gitlab>>).options) });
  const issue = hosted.issue(7, "Slugs keep extra spaces as dashes", "slug() should trim.");
  const prefix2 = prefix.toLowerCase();
  const branch = `conveyor/${prefix2}7-slugs-keep-extra-spaces-as-dashes`;
  const bare = join(made.base, "pilot.git");
  /** What a person does: a commit of their own on a branch of the repository, pushed to it. */
  const pushAs = (onBranch: string, files: { [path: string]: string }, message: string, by = { name: "Pat", email: "pat@example.com" }) => {
    const dir = join(made.base, `person-${Math.random().toString(36).slice(2)}`);
    git(made.base, "clone", "--quiet", bare, dir);
    git(dir, "checkout", "--quiet", onBranch);
    write(dir, files);
    git(dir, "add", "--all");
    git(dir, "-c", `user.name=${by.name}`, "-c", `user.email=${by.email}`, "-c", "commit.gpgsign=false", "commit", "--quiet", `--author=${by.name} <${by.email}>`, "-m", message);
    git(dir, "push", "--quiet", "origin", `HEAD:refs/heads/${onBranch}`);
  };
  /** What a person's "Update branch" does: merges one branch of the repository into another. */
  const pullInto = (onBranch: string, from: string) => {
    const dir = join(made.base, `person-${Math.random().toString(36).slice(2)}`);
    git(made.base, "clone", "--quiet", "--branch", onBranch, bare, dir);
    git(dir, "-c", "user.name=Pat", "-c", "user.email=pat@example.com", "-c", "commit.gpgsign=false", "merge", "--quiet", "--no-edit", `origin/${from}`);
    git(dir, "push", "--quiet", "origin", `HEAD:refs/heads/${onBranch}`);
  };
  const people = {
    labels: () => issue.labels.slice().sort(),
    say: (login: Login, body: string, options?: { at?: number; edited?: boolean; trusted?: boolean }) => (hosted as any).say(issue, login, body, options),
    /** A thumbs-up on Conveyor's newest comment that holds `holds`, or its newest comment; `edited` changes that comment afterwards. */
    react: (login: Login, options: { at?: number; holds?: string; content?: string } = {}) =>
      (hosted as any).react(issue, options.holds ?? "conveyor-comment: ", login, options.content, options.at),
    /** A person puts a label on the issue; the tracker's events say who. */
    label: (login: Login, name: string, at?: number) => (hosted as any).addLabel(issue, login, name, at),
    editOurs: (holds = "conveyor-comment: ") => (hosted as any).edit(issue, holds),
    /** What Conveyor itself wrote on the issue. */
    ours: () => ("comments" in issue ? issue.comments : issue.notes).filter((c: any) => c.body.includes("<!-- conveyor-")).map((c: any) => c.body as string),
    /** What Conveyor itself wrote on the change request. */
    onChange: () => ((kind === "github" ? (hosted as any).pulls[0].comments : (hosted as any).merges[0].notes) as { body: string }[])
      .filter((c) => c.body.includes("<!-- conveyor-")).map((c) => c.body),
    /** The plan the newest question names. */
    plan: () => /\/convey approve ([0-9a-f]{10})/.exec(people.ours().at(-1)!)?.[1]!,
  };
  const start = () => {
    const engine = new Engine({
      store: new SqliteJournal(journal), dataDir: made.data, executor: extra.executor,
      backends: { agent: model.backend, deliver: new TicketDeliverer(() => sources().forge) },
    });
    const scheduler = new Scheduler(engine);
    const warnings: string[] = [];
    const intake = new Intake({
      engine, scheduler, root: made.factory,
      tracker: (p: Project) => (p.id === projectId ? { ...sources(), label: "conveyor:ready" }
        : p.id === extra.second?.id ? { ...sources(), source: new GitHubTickets({ ...h.options, prefix: extra.second.prefix }), label: "conveyor:ready" } : null),
      owns: (id) => id.startsWith(prefix) || (!!extra.second && id.startsWith(`${extra.second.prefix}-`)),
      warn: (message) => void warnings.push(message),
    });
    const runs = () => engine.store.runs();
    /** An answered run still reads as waiting until the scheduler drives it, so only an open gate keeps one at rest. */
    const atRest = async (run: RunRow) => run.state === "waiting"
      ? (await engine.store.gates(run.runId)).some((gate) => gate.answeredAt === null)
      // A run held for tickets it still waits for is at rest; one released is not until it starts.
      : run.state === "queued" ? holdCause(run.reason) === "links" && waitsFor(openLinks(await engine.store.events(LINKS_RUN)), run.project, run.ticket).length > 0
      : run.state !== "running";
    const once = async () => {
      await intake.tick();
      const deadline = Date.now() + (extra.waitMs ?? 30_000);
      while ((await Promise.all((await runs()).map(atRest))).includes(false)) {
        assert.ok(Date.now() < deadline, "timed out");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      for (const run of await runs()) await scheduler.settled(run.runId);
    };
    /** A poll applies what people wrote and runs on to the next gate; the next poll tells the issue about it. */
    const tick = async () => {
      await once();
      await once();
    };
    const events = async () => engine.store.events((await runs())[0]!.runId);
    /** One poll, which leaves the runs it started under way. */
    const poll = () => intake.tick();
    /** What `convey link` does: the ticket waits for the others. */
    const link = async (blocked: string, blockers: string[]) => addLinks(engine.store, (await loadDefinitions(made.factory)).definitions, blocked, blockers, "cli");
    return { engine, intake, tick, once, poll, runs, events, warnings, health: () => intake.health(), link };
  };
  const h = hosted as any;
  const change = () => (kind === "github" ? h.pulls[0].number : h.merges[0].iid) as number;
  /** A change request someone else opened from a branch of the repository. */
  const openByHand = (from: string) => {
    if (kind === "github") h.pulls.push({ number: 3, title: "By hand", body: "By hand.", head: from, base: "main", state: "open", merged: false, comments: [], threads: [] });
    else h.merges.push({ iid: 3, title: "By hand", description: "By hand.", source_branch: from, target_branch: "main", state: "opened", notes: [], discussions: [] });
  };
  /** What Conveyor itself wrote on any issue of the played GitHub. */
  const commentsOf = (n: number) => (h.issues.get(n).comments as { body: string }[]).filter((c) => c.body.includes("<!-- conveyor-")).map((c) => c.body);
  return { ...people, openByHand, commentsOf, source: () => sources().source, forge: () => sources().forge, issue, made, model, start, hosted: h, branch, pushAs, pullInto, change,
    thread: (thread: { login: "bob" | "mallory"; body: string; path?: string; line?: number; resolved?: boolean }) => h.thread(change(), thread),
    sayOnChange: (login: Login, body: string) => h.sayOnChange(change(), login, body),
    finish: (how: "merged" | "closed") => h.finish(change(), how),
    head: (ref = branch) => h.git("rev-parse", ref) as string, pulls: () => (kind === "github" ? (hosted as any).pulls : (hosted as any).merges).length as number };
}

