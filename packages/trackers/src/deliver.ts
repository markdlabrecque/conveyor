// The deliver step: one commit on the run's base, pushed as conveyor/<ticket>-<slug>,
// and a change request with a short summary for people and the run's record,
// collapsed, for agents. It runs on this computer; the run's container cannot push.
import { execFile } from "node:child_process";
import { NO_PICTURES, postPictures, type Posted } from "./pictures.ts";
import {
  bothNames, changeSize, dependencyChanges, describeChanges, git, noDependencyChanges, oversize, targetOf, type DependencyChanges, type BrowserOutput, type ChangeRequest, type ChecksOutput, type Deliverer, type Delivery, type DeliveryRequest, type Forge, type Json, type Project, type SiteUpdateResult, type Ticket, type VendorDelivery,
} from "@conveyor/kernel";
import { changeTitle } from "./title.ts";
import { workflowRefusal } from "./workflow-files.ts";

const slug = (text: string, length: number) =>
  text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, length).replace(/^-+|-+$/g, "");

export function branchName(ticket: { id: string; title: string }): string {
  return `conveyor/${[slug(ticket.id, 40) || "ticket", slug(ticket.title, 40)].filter(Boolean).join("-")}`;
}

/** The branch a ticket is delivered to: the one it was given, or the one its id and title name. */
export const branchOf = (ticket: { id: string; title: string; branch?: string }): string => ticket.branch ?? branchName(ticket);

/** The change request on this branch, or on the one whose start is the other product name. */
async function changeOf(forge: Forge, branch: string): Promise<ChangeRequest | null> {
  for (const name of bothNames(branch)) {
    const found = await forge.findChangeRequest(name);
    if (found) return found;
  }
  return null;
}

type Named = { gate: string; test: string };
interface Check {
  results: { name: string; exitCode: number }[];
  preexisting: string[];
  unchecked?: string[];
  unstable?: { gate: string; tests: string[] }[];
  removed?: Named[];
  newlySkipped?: Named[];
  preexistingTests?: Named[];
}

/**
 * How a ticket is named in text a person reads: an issue of a GitLab project, or an old GL-n id, as #211, which GitLab
 * links; any other as its id.
 */
export const ticketRef = (id: string, project?: Pick<Project, "tracker">): string => {
  const number = (project?.tracker?.kind === "gitlab" ? /-([1-9]\d*)$/ : /^GL-([1-9]\d*)$/).exec(id)?.[1];
  // Tickets kept in another repository than the code are named in full, so the code repository never links its own issue.
  const shared = project?.tracker?.kind === "gitlab" ? project.tracker.ticketRepository : undefined;
  return number ? `${typeof shared === "string" ? shared : ""}#${number}` : id;
};

const list = (items: unknown): string[] => (Array.isArray(items) ? items.map(String) : []);
const section = (title: string, items: string[]) => (items.length ? [`**${title}**`, "", ...items.map((i) => `- ${i}`), ""] : []);

export interface MadeUp { file: string; stands_for: string; capture: string }

/**
 * The files that hold made-up data where real data was asked for, from what each step of a run returned, in order. A file
 * that several steps name is told once, in the newest words.
 */
export function madeUpData(outputs: readonly unknown[]): MadeUp[] {
  const found = new Map<string, MadeUp>();
  for (const output of outputs) {
    const said = (output as { made_up?: unknown } | null | undefined)?.made_up;
    if (Array.isArray(said)) for (const item of said as MadeUp[]) found.set(item.file, item);
  }
  return [...found.values()];
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const quote = (text: string) => `\`${oneLine(text).replaceAll("`", "'")}\``;

/** What a person reads about made-up data, above "For agents": the files and what each stands in for. */
export const madeUpText = (items: MadeUp[]): string[] =>
  items.length ? ["**Made-up data, not real: a real capture is still needed**", "", ...items.map((m) => `- ${quote(m.file)} stands in for ${oneLine(m.stands_for)}`), ""] : [];

/** How to capture the real data, for "For agents". */
export const captureText = (items: MadeUp[]): string[] =>
  section("Real data to capture, in place of the made-up data", items.map((m) => `${quote(m.file)}: ${oneLine(m.capture)}`));

/** Each gate as the last step that ran it saw it, the baseline left out, and the gates that already failed before. */
function latestGates(input: { [k: string]: Json }): { latest: Map<string, number>; preexisting: Set<string> } {
  const latest = new Map<string, number>();
  const preexisting = new Set<string>();
  for (const [step, check] of Object.entries((input.checks ?? {}) as unknown as { [step: string]: Check })) {
    if (step === "baseline") continue;
    for (const result of check.results) latest.set(result.name, result.exitCode);
    for (const name of check.preexisting) preexisting.add(name);
  }
  return { latest, preexisting };
}

/** Whether the run's gates passed, as the change request tells them: some gate ran, each one's latest run passed, and the change fits its target. */
export function gatesPassed(input: { [k: string]: Json }): boolean {
  const { latest } = latestGates(input);
  return input.unfit == null && latest.size > 0 && [...latest.values()].every((code) => code === 0);
}

/** The description of a change request, from what the deliver step is given. */
export function changeText(runId: string, ticket: { id: string }, input: { [k: string]: Json }, dependencies?: DependencyChanges, pictures: Posted = NO_PICTURES, project?: Pick<Project, "tracker">): string {
  const given = (input.inputs ?? {}) as { [k: string]: any };
  const plan = given.plan ?? {};
  const change = given.implement ?? {};
  const review = given.rereview ?? given.review ?? {};
  const unfit = input.unfit as { branch: string | null; conflicts: string[] } | undefined;
  const madeUp = madeUpData(Object.values(given));
  const checks = Object.entries((input.checks ?? {}) as unknown as { [step: string]: Check });
  const { latest, preexisting } = latestGates(input);
  // A warning names the rule, the file and the reason; a finding never carries the text that raised it.
  const warnings = ((input.ruleFindings as { findings?: { rule: string; mode: string; path: string; line?: number; reason: string }[] } | undefined)?.findings ?? [])
    .filter((f) => f.mode === "warn")
    .map((f) => `${f.rule}: ${f.path}${f.line ? `:${f.line}` : ""}, ${f.reason}`);
  const passed = [...latest].filter(([, code]) => code === 0).map(([name]) => name);
  const stillFailing = [...preexisting].filter((name) => latest.get(name) !== 0);
  const all = <T>(pick: (check: Check) => T[] | undefined) => checks.filter(([step]) => step !== "baseline").flatMap(([, check]) => pick(check) ?? []);
  const unchecked = [...new Set(all((c) => c.unchecked))];
  const unstable = all((c) => c.unstable);
  const removed = all((c) => c.removed);
  const skipped = all((c) => c.newlySkipped);
  const oldTests = all((c) => c.preexistingTests);
  const named = (items: Named[]) => items.map((i) => quote(`${i.gate}: ${i.test}`));
  return [
    String(change.summary ?? plan.summary ?? ""),
    "",
    `- Ticket: ${ticketRef(ticket.id, project)}`,
    ...(passed.length ? [`- Gates passed: ${passed.join(", ")}`] : []),
    ...(stillFailing.length ? [`- Already failing before this change: ${stillFailing.join(", ")}`] : []),
    ...(warnings.length ? ["", "**Rule warnings**", "", ...warnings.map((w) => `- ${w}`)] : []),
    ...(unchecked.length ? [`- Failed before this change with no test report, so a new failure in ${unchecked.join(", ")} cannot be told from the old one`] : []),
    ...(unstable.length ? [`- Unstable: ${[...new Set(unstable.map((u) => u.gate))].join(", ")} failed once and then differed on a second run of the same tree`] : []),
    ...(removed.length ? [`- Tests removed since the base commit: ${removed.length}`] : []),
    ...(skipped.length ? [`- Tests newly skipped: ${skipped.length}`] : []),
    ...(dependencies && !noDependencyChanges(dependencies) ? [`- Packages: ${describeChanges(dependencies)}`] : []),
    ...(pictures.line ? [`- Browser: ${pictures.line}`] : []),
    ...(pictures.facts ?? []).map((f) => `- ${f}`),
    "",
    ...(unfit ? [unfit.conflicts.length
      ? `**Conflicts with ${unfit.branch ? quote(unfit.branch) : "the target branch"}** in ${unfit.conflicts.map(quote).join(", ")}. Not resolved; this change stands on the commit it started from.`
      : `**Does not pass together with the newest ${unfit.branch ? quote(unfit.branch) : "target branch"}**. This change stands on the commit it started from.`, ""] : []),
    ...madeUpText(madeUp),
    // What the ticket asked for and is not met, or was not checked: said first, with the picture right after.
    ...(pictures.open ?? []),
    ...(pictures.section.length ? [...pictures.section, ""] : []),
    "<details><summary>For agents</summary>",
    "",
    `Run: ${runId}`,
    "",
    ...(pictures.agents.length ? [...pictures.agents, ""] : []),
    "**Plan**",
    "",
    String(plan.summary ?? "None."),
    "",
    ...section("Steps", list(plan.steps)),
    ...section("Files", list(plan.files)),
    ...section("Risks", list(plan.risks)),
    ...captureText(madeUp),
    ...section("Tests added", list(change.tests_added)),
    // The implementer writes before the gates run, so its word on what ran is not the last one.
    ...section("Implementer's notes, written before the gates ran", list(change.notes)),
    ...section("Reviewer's notes", list(review.notes)),
    ...section("Tests already failing before this change", named(oldTests)),
    ...section("Unstable", unstable.map((u) => quote(`${u.gate}: ${u.tests.join("; ")}`))),
    ...section("Tests removed", named(removed)),
    ...section("Tests newly skipped", named(skipped)),
    "**Gate results**",
    "",
    "| Step | Gate | Exit code |",
    "| --- | --- | --- |",
    ...checks.flatMap(([step, check]) => check.results.map((r) => `| ${step} | ${r.name} | ${r.exitCode} |`)),
    "",
    "</details>",
    "",
  ].join("\n");
}

/** One item of a risk report: an update by name, how risky it is, and why. */
export interface RiskItem { name: string; risk: "low" | "medium" | "high"; reason: string }
const RISKS = ["low", "medium", "high"];

/**
 * The description of a vendor delivery: what the site update changed, from its result, and how risky each update is,
 * from the risk report. It has no plan; a file revert does not undo a database upgrade, and it says so.
 */
export function vendorText(runId: string, ticket: { id: string }, input: { [k: string]: Json }, project?: Pick<Project, "tracker">): string {
  const vendor = input.vendor as unknown as VendorDelivery;
  const given = (input.inputs ?? {}) as { [k: string]: any };
  const result: Partial<SiteUpdateResult> = given[vendor.result] ?? {};
  const report = Array.isArray(given[vendor.risk]?.items) ? (given[vendor.risk].items as Partial<RiskItem>[]) : [];
  const riskOf = (name: string) => report.find((r) => r?.name === name && RISKS.includes(String(r.risk)));
  const arr = <T>(items: T[] | undefined): T[] => (Array.isArray(items) ? items : []);
  const updated = arr(result.updated);
  const highest = RISKS.findLast((level) => updated.some((u) => riskOf(u.name)?.risk === level));
  const { latest } = latestGates(input);
  const passed = [...latest].filter(([, code]) => code === 0).map(([name]) => name);
  const warnings = ((input.ruleFindings as { findings?: { rule: string; mode: string; path: string; line?: number; reason: string }[] } | undefined)?.findings ?? [])
    .filter((f) => f.mode === "warn")
    .map((f) => `${f.rule}: ${quote(f.path)}${f.line ? `:${f.line}` : ""}, ${oneLine(f.reason)}`);
  const checks = Object.entries((input.checks ?? {}) as unknown as { [step: string]: Check });
  const upgrades = arr(result.databaseUpgrades);
  return [
    `${updated.length} updated, ${highest ? `highest risk: ${highest}` : "risk not assessed"}.`,
    "",
    `- Ticket: ${ticketRef(ticket.id, project)}`,
    ...(passed.length ? [`- Gates passed: ${passed.join(", ")}`] : []),
    ...(warnings.length ? ["", "**Rule warnings**", "", ...warnings.map((w) => `- ${w}`)] : []),
    "",
    ...section("Updates", updated.map((u) => {
      const risk = riskOf(u.name);
      return `${quote(u.name)} (${u.kind}): ${quote(u.from)} → ${quote(u.to)}, ${risk ? `risk ${risk.risk}: ${oneLine(String(risk.reason ?? ""))}` : "risk not assessed"}`;
    })),
    ...section("Raised constraints", arr(result.raised).map((r) => `${quote(r.name)}: ${quote(r.from)} → ${quote(r.to)}`)),
    ...section("Repairs", arr(result.repairs).map((r) => `${r.kind} ${quote(r.name)}: ${quote(r.from)} → ${quote(r.to)}: ${oneLine(r.why)}`)),
    ...section("Files the repair changed", arr(result.repairFiles).map(String).map(quote)),
    ...section("Configuration changes", arr(result.configChanges).map(String).map(quote)),
    ...(upgrades.length ? [
      ...section("Database upgrades", upgrades.map((d) => `${quote(d.name)}: ${d.ok ? "ok" : "failed"}`)).slice(0, -1),
      "", "Reverting these files does not undo a database upgrade; restore the database from a backup taken before it.", "",
    ] : []),
    ...section("Failed", arr(result.failed).map((f) => quote(f.name))),
    ...section("Pending", arr(result.pending).map((p) => `${quote(p.name)}: ${quote(p.version)} → ${p.offered ? quote(p.offered) : "none offered"}: ${oneLine(p.reason)}`)),
    ...section("Outside constraints", arr(result.availableNotApplied).map((a) => `${quote(a.name)}: ${quote(a.version)}, latest ${quote(a.latest)}`)),
    "<details><summary>For agents</summary>",
    "",
    `Run: ${runId}`,
    "",
    ...section("Unchecked plugins", arr(result.unchecked).map(String).map(quote)),
    ...section("Skipped themes", arr(result.skippedThemes).map(String).map(quote)),
    "**Gate results**",
    "",
    "| Step | Gate | Exit code |",
    "| --- | --- | --- |",
    ...checks.flatMap(([step, check]) => check.results.map((r) => `| ${step} | ${r.name} | ${r.exitCode} |`)),
    "",
    "</details>",
    "",
  ].join("\n");
}

/** A commit of `tree` on `parents`. Its date is `date`, so that a delivery tried again makes the same commit. */
async function commitOf(repository: string, tree: string, parents: string[], message: string, date: string): Promise<string> {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Conveyor", GIT_AUTHOR_EMAIL: CONVEYOR_EMAIL, GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: "Conveyor", GIT_COMMITTER_EMAIL: CONVEYOR_EMAIL, GIT_COMMITTER_DATE: date,
  };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) delete (env as NodeJS.ProcessEnv)[name];
  return new Promise((resolve, reject) => {
    execFile("git", ["-c", "commit.gpgsign=false", "commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", message], { cwd: repository, env },
      (error, stdout, stderr) => (error ? reject(new Error(`git commit-tree: ${stderr.trim() || error.message}`)) : resolve(stdout.trim())));
  });
}

/** The author of every commit Conveyor makes. A commit by anyone else was added by a person. */
export const CONVEYOR_EMAIL = "conveyor@localhost";

/** Whether a commit is Conveyor's own, under either product name. */
export const isOwnEmail = (email: string): boolean => email === CONVEYOR_EMAIL || email === "foundry@localhost";

const treeOf = async (repository: string, commit: string) => (await git(repository, "rev-parse", `${commit}^{tree}`)).trim();
const dateOf = async (repository: string, commit: string) => (await git(repository, "show", "--no-patch", "--format=%cI", commit)).trim();

/** The tree of `head` as one commit on `base`. */
async function squash(repository: string, base: string, head: string, message: string): Promise<string> {
  const tree = await treeOf(repository, head);
  if (tree === (await treeOf(repository, base))) throw new Error("the run changed nothing, so there is nothing to deliver");
  return commitOf(repository, tree, [base], message, await dateOf(repository, head));
}

export class TicketDeliverer implements Deliverer {
  #forge: (project: Project) => Forge & { problem?(): Promise<string | null> };

  /** `forge` gives the project's forge, and throws when the project names none it knows. */
  constructor(forge: (project: Project) => Forge & { problem?(): Promise<string | null> }) {
    this.#forge = forge;
  }

  async check(project: Project): Promise<string[]> {
    try {
      const problem = await this.#forge(project).problem?.();
      return problem ? [`project "${project.id}": ${problem}`] : [];
    } catch (error) {
      return [`project "${project.id}": ${(error as Error).message}`];
    }
  }

  async refuses(project: Project, ticket: Ticket): Promise<string | null> {
    const refused = await workflowRefusal(this.#forge(project), ticket);
    return refused && `ticket "${ticket.id}" asks for "${refused.words}": ${refused.why}`;
  }

  async refresh(project: Project): Promise<void> {
    await (this.#forge(project) as Forge & { mirror?(dir: string): Promise<void> }).mirror?.(project.repo);
  }

  async find(request: DeliveryRequest): Promise<Delivery | null> {
    const forge = this.#forge(request.project);
    const branch = branchOf(request.ticket);
    if (request.ticket.revise) {
      // A revision is a commit that carries its key, so that a resumed run finds it already pushed.
      const { repository } = request.workspace;
      if (!(await forge.fetchBranch(repository, branch))) return null;
      const trailers = bothNames(request.key).flatMap((key) => [`--grep=Conveyor-Key: ${key}`, `--grep=Foundry-Key: ${key}`]);
      const found = (await git(repository, "log", "--fixed-strings", ...trailers, "--format=%H", "-1", `${request.baseCommit}..refs/conveyor/tip`)).trim();
      const change = found ? await forge.findChangeRequest(branch) : null;
      return change ? { url: change.url, branch, text: found, ...(await this.#oversize(request, forge, change, found)) } : null;
    }
    const found = await changeOf(forge, branch);
    if (!found || !bothNames(request.key).includes(found.key)) return null;
    return { url: found.url, branch: found.branch, text: `# ${found.title}\n\n${found.body}` };
  }

  async deliver(request: DeliveryRequest): Promise<Delivery> {
    const { project, ticket, workspace, baseCommit, head, runId, key, input } = request;
    const forge = this.#forge(project);
    const branch = branchOf(ticket);
    if (ticket.revise) return this.#revise(request, forge, branch);
    if (await changeOf(forge, branch)) {
      throw new Error(`${branch} already has a change request from another run`);
    }
    const title = changeTitle(project, ticket);
    const pictures = await this.#pictures(request, forge);
    const commit = await squash(workspace.repository, baseCommit, head, `${title}\n\nTicket ${ticketRef(ticket.id, project)}, run ${runId}.`);
    await forge.pushBranch({ repository: workspace.repository, commit, branch });
    const made = await forge.openChangeRequest({
      branch, title, key,
      body: input.vendor ? vendorText(runId, ticket, input, project) : changeText(runId, ticket, input, await dependencyChanges(workspace.repository, baseCommit, head), pictures, project), ...(project.branch && { base: project.branch }),
    });
    return { url: made.url, branch: made.branch, text: `# ${made.title}\n\n${made.body}`, ...(await this.#merge(project, forge, made, input, commit)) };
  }

  /**
   * Merges the change request when the project opted in, its gates passed, and it goes into the project's branch, which
   * is never main. A forge that merges it later once its required checks pass says so. Anything else leaves it open and
   * says why; a failed merge never undoes the delivery.
   */
  async #merge(project: Project, forge: Forge, change: ChangeRequest, input: { [k: string]: Json }, headSha: string): Promise<{ merged?: string }> {
    if (project.merge?.enabled !== true) return {};
    const open = (reason: string) => ({ merged: `left open: ${reason}` });
    const base = project.branch;
    if (!gatesPassed(input)) return open("the run's gates did not all pass");
    if (!base || base === "main") return open("Conveyor merges only into the project's branch, never into main");
    if (change.base !== base) return open(`it targets ${change.base}, not ${base}`);
    if (!forge.merge) return open("this forge cannot merge");
    try {
      const done = await forge.merge(change, { base, method: project.merge.method ?? "squash", headSha });
      if (done.merged) return { merged: `merged into ${base}` };
      // Not merged: GitHub merges it later, and only its merge is recorded as one.
      return "queued" in done ? { merged: `will merge into ${base} when its required checks pass` } : open(done.reason);
    } catch (error) {
      return open((error as Error).message.split("\n")[0]!);
    }
  }

  /** The browser step's last result, posted to the project. A picture that cannot be posted is left out and never stops a delivery. */
  async #pictures(request: DeliveryRequest, forge: Forge): Promise<Posted> {
    const inputs = (request.input.inputs ?? {}) as { browse?: BrowserOutput | null; checks?: ChecksOutput | null };
    const browse = inputs.browse ?? null;
    try {
      return await postPictures(browse, request.picture, forge, request.ticket.id, { checks: inputs.checks ?? null });
    } catch (error) {
      return { line: `Pictures were not posted: ${(error as Error).message.split("\n")[0]}`, section: [], agents: [] };
    }
  }

  /**
   * One more commit on the change request's branch. It stands on the branch as it is now: a person's commit
   * made while the run worked is kept, with the run's change replayed on it. Nothing is overwritten.
   */
  async #revise(request: DeliveryRequest, forge: Forge, branch: string): Promise<Delivery> {
    const { project, ticket, workspace, baseCommit, head, runId, key } = request;
    const { repository } = workspace;
    const revise = ticket.revise!;
    const change = await forge.findChangeRequest(branch);
    if (!change || (change.state ?? "open") !== "open") throw new Error(`${branch} has no open change request to revise`);
    const tip = await forge.fetchBranch(repository, branch);
    if (!tip) throw new Error(`${branch} no longer exists`);
    // Its gates ran on this head and the base branch together, and nobody asked for more: a newer head gets a run of its own.
    if (revise.catchUp === "merge" && tip !== baseCommit) throw new Error(`${branch} got new commits while the merge of ${change.base} was checked`);
    let tree: string;
    if (tip === baseCommit) tree = await treeOf(repository, head);
    else {
      try {
        await git(repository, "merge-base", "--is-ancestor", baseCommit, tip);
      } catch {
        throw new Error(`${branch} was rewritten while the run worked; Conveyor does not build on that`);
      }
      try {
        tree = (await git(repository, "merge-tree", "--write-tree", `--merge-base=${baseCommit}`, tip, head)).split("\n")[0]!.trim();
      } catch {
        throw new Error(`a person pushed to ${branch} while the run worked, and the revision conflicts with it`);
      }
    }
    const parents = [tip, ...(revise.merge ? [revise.merge] : [])];
    if (tree === (await treeOf(repository, tip)) && !revise.merge) throw new Error("the revision changed nothing, so there is nothing to push");
    const title = ticket.title.replace(/\s+/g, " ").trim() || ticket.id;
    const subject = revise.catchUp === "merge" ? `Merge ${change.base} into ${branch}` : `Revise: ${title}`;
    const what = revise.catchUp ? `Brings ${ticketRef(ticket.id, project)} up to date with ${change.base}` : `Revision ${revise.round} of ${ticketRef(ticket.id, project)}`;
    const message = `${subject}\n\n${what}, run ${runId}.\n\nConveyor-Key: ${key}`;
    const commit = await commitOf(repository, tree, parents, message, await dateOf(repository, head));
    const size = await this.#oversize(request, forge, change, commit);
    await forge.pushBranch({ repository, commit, branch });
    return { url: change.url, branch, text: message, ...size, ...(await this.#merge(project, forge, change, request.input, commit)) };
  }

  /**
   * What is said of a revised change request whose pushed commit is over the size limit. The rules measured the run's own
   * tree; this one can also hold what a person pushed meanwhile, a newer target branch they merged in included.
   */
  async #oversize(request: DeliveryRequest, forge: Forge, change: ChangeRequest, commit: string): Promise<{ oversize?: string }> {
    const { repository } = request.workspace;
    const newest = await forge.fetchBranch(repository, change.base);
    const target = newest ? (await git(repository, "merge-base", commit, newest)).trim() : targetOf(request.ticket.revise);
    const said = target ? oversize(request.project.rules ?? {}, await changeSize(repository, target, commit)) : null;
    return said ? { oversize: said } : {};
  }
}
