// The browser step's app and browser, played: the old version shows the support lookup as merge request 289 first drew
// it, the new one as it ends. Shared by the browser step's tests on a played GitLab and a played GitHub.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LocalExecutor, type BrowseRequest, type Browsed, type CheckFile, type CheckResult, type Executor, type Measure, type TestRun, type Workspace } from "@conveyor/kernel";
import { commitAll, write } from "./support.ts";

const fixture = (name: string) => readFileSync(new URL(`../../kernel/test/fixtures/browser/${name}.png`, import.meta.url));
export const DIGEST = `mcr.microsoft.com/playwright:v1.59.1-noble@sha256:${"b0ab6f3c".repeat(8)}`;
export const SETTINGS = `browser: { start: "node app.js", port: 3000, ready: "/", visible: ["src/**"], image: ${JSON.stringify(DIGEST)}, playwright: "1.59.1" },`;
export const PAGES = [{ address: "/support", name: "support", signIn: false }];

/** The old version shows the support lookup as merge request 289 first drew it; the new one as it ends; a file marks one that will not start. */
export class Browsers implements Executor {
  readonly requests: BrowseRequest[] = [];
  readonly started: string[] = [];
  /** The commit each old-version workspace was made on. */
  readonly bases: string[] = [];
  /** Which picture the new version shows on its nth look, when it is not always the finished one. */
  looks: (nth: number) => "before" | "after" = () => "after";
  /** What the project's tests did, by side and by how many looks the new version has had; unset: they are not run. */
  tests?: (side: "old" | "new", nth: number, source: string) => TestRun;
  /** What each ticket check did on an app of the given side; `nth` counts the new version's runs of checks. */
  checks?: (side: "old" | "new", nth: number, source: string, names: string[], files: CheckFile[]) => CheckResult[];
  /** What the pages measure of themselves, by side. */
  measure?: (side: "old" | "new", view: string) => Measure | undefined;
  newChecks = 0;
  readonly #local = new LocalExecutor();
  readonly newVersion: (source: string, nth: number) => boolean;
  readonly oldVersion: boolean;
  constructor(newVersion: (source: string, nth: number) => boolean = () => true, oldVersion = true) {
    this.newVersion = newVersion;
    this.oldVersion = oldVersion;
  }
  async prepare(run: Parameters<Executor["prepare"]>[0]): Promise<Workspace> {
    const workspace = await this.#local.prepare(run);
    const old = run.runId.endsWith("-before");
    if (old) this.bases.push(run.baseCommit);
    return new Proxy(workspace, {
      get: (target, key) => {
        if (key === "browse") {
          return async (request: BrowseRequest): Promise<Browsed> => {
            this.requests.push(request);
            const source = readFileSync(join(workspace.dir, "src/slug.js"), "utf8");
            const ok = old ? this.oldVersion : this.newVersion(source, this.started.filter((s) => s.startsWith("new")).length + 1);
            this.started.push(`${old ? "old" : "new"}:${ok}`);
            const nth = this.started.filter((s) => s.startsWith("new")).length;
            const side = old ? "before" : this.looks(nth);
            if (!ok) return { started: false, reason: "the app exited with code 1", shots: [], notes: [] };
            const side2 = old ? "old" : "new";
            if (request.checks) {
              const names = request.checks.only ?? request.checks.files.map((f) => f.name);
              return { started: true, reason: "", shots: [], notes: [], checks: this.checks?.(side2, old ? 0 : ++this.newChecks, source, names, request.checks.files) ?? [] };
            }
            return {
              started: true, reason: "", notes: [],
              ...(request.tests && this.tests && { tests: this.tests(side2, nth, source) }),
              shots: request.pages.flatMap((page) => (["desktop", "phone"] as const).map((view) => ({
                page: page.name, view, status: 200, failedHosts: [], offline: false, ...(this.measure?.(old ? "old" : "new", view) && { measure: this.measure(old ? "old" : "new", view) }),
                png: fixture(`${view === "desktop" ? "support" : "phone"}-${side}`),
              }))),
            };
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
}

/** A sample repository that holds a lockfile with the Playwright the project settings name, and a factory that runs the browser workflow. */
export const prepared = (made: { repo: string; factory: string }) => {
  write(made.repo, { "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/@playwright/test": { version: "1.59.1" } } }) });
  commitAll(made.repo, "chore: lock Playwright");
  const file = join(made.factory, "factory/projects/pilot.ts");
  writeFileSync(file, readFileSync(file, "utf8").replace('workflow: "ticket-to-merge-request",', 'workflow: "ticket-to-merge-request-browser",'));
  commitAll(made.factory, "chore: browser workflow");
};

