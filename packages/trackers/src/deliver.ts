// The deliver step: one commit on the run's base, pushed as foundry/<ticket>-<slug>,
// and a change request with a short summary for people and the run's record,
// collapsed, for agents. It runs on this computer; the run's container cannot push.
import { execFile } from "node:child_process";
import {
  dependencyChanges, describeChanges, git, noDependencyChanges, type DependencyChanges, type Deliverer, type Delivery, type DeliveryRequest, type Forge, type Json, type Project,
} from "@foundry/kernel";

const slug = (text: string, length: number) =>
  text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, length).replace(/^-+|-+$/g, "");

export function branchName(ticket: { id: string; title: string }): string {
  return `foundry/${[slug(ticket.id, 40) || "ticket", slug(ticket.title, 40)].filter(Boolean).join("-")}`;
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

const list = (items: unknown): string[] => (Array.isArray(items) ? items.map(String) : []);
const section = (title: string, items: string[]) => (items.length ? [`**${title}**`, "", ...items.map((i) => `- ${i}`), ""] : []);

/** The description of a change request, from what the deliver step is given. */
export function changeText(runId: string, ticket: { id: string }, input: { [k: string]: Json }, dependencies?: DependencyChanges): string {
  const given = (input.inputs ?? {}) as { [k: string]: any };
  const plan = given.plan ?? {};
  const change = given.implement ?? {};
  const review = given.review ?? {};
  const checks = Object.entries((input.checks ?? {}) as unknown as { [step: string]: Check });
  // Each gate as the last step that ran it saw it.
  const latest = new Map<string, number>();
  const preexisting = new Set<string>();
  for (const [step, check] of checks) {
    if (step === "baseline") continue;
    for (const result of check.results) latest.set(result.name, result.exitCode);
    for (const name of check.preexisting) preexisting.add(name);
  }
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
  const quote = (text: string) => `\`${text.replaceAll("`", "'")}\``;
  const named = (items: Named[]) => items.map((i) => quote(`${i.gate}: ${i.test}`));
  return [
    String(change.summary ?? plan.summary ?? ""),
    "",
    `- Ticket: ${ticket.id}`,
    ...(passed.length ? [`- Gates passed: ${passed.join(", ")}`] : []),
    ...(stillFailing.length ? [`- Already failing before this change: ${stillFailing.join(", ")}`] : []),
    ...(warnings.length ? ["", "**Rule warnings**", "", ...warnings.map((w) => `- ${w}`)] : []),
    ...(unchecked.length ? [`- Failed before this change with no test report, so a new failure in ${unchecked.join(", ")} cannot be told from the old one`] : []),
    ...(unstable.length ? [`- Unstable: ${[...new Set(unstable.map((u) => u.gate))].join(", ")} failed once and then differed on a second run of the same tree`] : []),
    ...(removed.length ? [`- Tests removed since the base commit: ${removed.length}`] : []),
    ...(skipped.length ? [`- Tests newly skipped: ${skipped.length}`] : []),
    ...(dependencies && !noDependencyChanges(dependencies) ? [`- Packages: ${describeChanges(dependencies)}`] : []),
    "",
    "<details><summary>For agents</summary>",
    "",
    `Run: ${runId}`,
    "",
    "**Plan**",
    "",
    String(plan.summary ?? "None."),
    "",
    ...section("Steps", list(plan.steps)),
    ...section("Files", list(plan.files)),
    ...section("Risks", list(plan.risks)),
    ...section("Tests added", list(change.tests_added)),
    ...section("Notes", [...list(change.notes), ...list(review.notes)]),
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

/**
 * The tree of `head` as one commit on `base`. Its date is `head`'s, so that a
 * delivery tried again makes the same commit.
 */
async function squash(repository: string, base: string, head: string, message: string): Promise<string> {
  const tree = (await git(repository, "rev-parse", `${head}^{tree}`)).trim();
  if (tree === (await git(repository, "rev-parse", `${base}^{tree}`)).trim()) {
    throw new Error("the run changed nothing, so there is nothing to deliver");
  }
  const date = (await git(repository, "show", "--no-patch", "--format=%cI", head)).trim();
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Foundry", GIT_AUTHOR_EMAIL: "foundry@localhost", GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: "Foundry", GIT_COMMITTER_EMAIL: "foundry@localhost", GIT_COMMITTER_DATE: date,
  };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) delete (env as NodeJS.ProcessEnv)[name];
  return new Promise((resolve, reject) => {
    execFile("git", ["-c", "commit.gpgsign=false", "commit-tree", tree, "-p", base, "-m", message], { cwd: repository, env },
      (error, stdout, stderr) => (error ? reject(new Error(`git commit-tree: ${stderr.trim() || error.message}`)) : resolve(stdout.trim())));
  });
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

  async find(request: DeliveryRequest): Promise<Delivery | null> {
    const found = await this.#forge(request.project).findChangeRequest(branchName(request.ticket));
    if (found?.key !== request.key) return null;
    return { url: found.url, branch: found.branch, text: `# ${found.title}\n\n${found.body}` };
  }

  async deliver(request: DeliveryRequest): Promise<Delivery> {
    const { project, ticket, workspace, baseCommit, head, runId, key, input } = request;
    const forge = this.#forge(project);
    const branch = branchName(ticket);
    if (await forge.findChangeRequest(branch)) {
      throw new Error(`${branch} already has a change request from another run`);
    }
    const title = ticket.title.replace(/\s+/g, " ").trim() || ticket.id;
    const commit = await squash(workspace.repository, baseCommit, head, `${title}\n\nTicket ${ticket.id}, run ${runId}.`);
    await forge.pushBranch({ repository: workspace.repository, commit, branch });
    const made = await forge.openChangeRequest({
      branch, title, key, body: changeText(runId, ticket, input, await dependencyChanges(workspace.repository, baseCommit, head)), ...(project.branch && { base: project.branch }),
    });
    return { url: made.url, branch: made.branch, text: `# ${made.title}\n\n${made.body}` };
  }
}
