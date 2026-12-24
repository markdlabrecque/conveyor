// The played model and the played browser for the role cases. Every step around them is real: the engine, git, the
// gates, the local forge, the hidden checks. Each case has a right way for the model to answer and a wrong one that
// passes the visible gates; the right one works only from what the case's rules said, so a rule whose words never
// reached the agent turns the right way into the wrong one.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentBackend, BrowseRequest, Browsed, CheckResult, Executor, Json, Workspace } from "@conveyor/kernel";
import { LocalExecutor } from "@conveyor/kernel";

export type Way = "right" | "wrong";

const fixture = (name: string) => readFileSync(new URL(`../../kernel/test/fixtures/browser/${name}.png`, import.meta.url));

type Inputs = { [name: string]: { [key: string]: unknown } | undefined };
const read = (dir: string, path: string) => readFileSync(join(dir, path), "utf8");
const put = (dir: string, path: string, text: string) => writeFileSync(join(dir, path), text);

const plan = (summary: string, extra: { [k: string]: Json } = {}): { [k: string]: Json } => ({ summary, steps: ["Make the change"], files: [], risks: [], needs_input: false, ...extra });
const change = (summary: string) => ({ summary, tests_added: [], notes: [], made_up: [] });

/** What the page says once the right change is in: the check the checker writes is a word short of it. */
const HOURS = "Monday to Friday, 9:00 to 17:00. Closed on Saturday and Sunday.";
const STRICT = "Monday to Friday 9:00 to 17:00";
const checkSource = (text: string) => `import { test, expect } from "@playwright/test";\n\ntest("the contact page lists the hours", async ({ page }) => {\n  await page.goto("/contact");\n  await expect(page.getByText("${text}")).toBeVisible();\n});\n`;

export interface Played { backend: AgentBackend; calls: string[] }

/** The model, played for the bench cases that reach a role. */
export function playedRoles(way: Way, options: { asksNothing?: boolean } = {}): Played {
  const calls: string[] = [];
  const backend: AgentBackend = {
    async run({ agent, input, workspace }): ReturnType<AgentBackend["run"]> {
      calls.push(agent.name);
      const dir = workspace.dir;
      const ticket = (input.ticket as { id: string }).id;
      const inputs = (input.inputs ?? {}) as Inputs;
      const said = (step: string) => String((inputs[step] as { comment?: unknown } | undefined)?.comment ?? "");
      const planText = String((inputs.plan as { summary?: unknown } | undefined)?.summary ?? "");
      const usage = { inputTokens: 1000, outputTokens: 100, costUsd: 0.01, turns: 1 };
      const done = (output: { [k: string]: Json }) => ({ usage, output });

      switch (agent.name) {
        case "planner":
          if (ticket === "BN-13" && !options.asksNothing) return done(plan("Show the shop's currency in front of each price.", { needs_input: true, question: "Which currency sign should the receipts use, and where does it go?" }));
          if (ticket === "BN-14") return done(plan("Add findOverdue(loans, today) to src/loans.js.", { files: ["src/loans.js"] }));
          if (ticket === "BN-17") return done(plan("Add the opening hours to the contact page.", { files: ["src/page.js"], points: ["The contact page lists the opening hours."], pages: [{ address: "/contact", name: "contact", signIn: false }] }));
          return done(plan("Make the change."));
        // A refiner or replanner that works from the person's words repeats them in its plan; one that does not, repeats the first plan.
        case "refiner":
          return done(plan(way === "right" ? `Show the currency sign a person gave: ${said("clarify")}` : "Show the shop's currency in front of each price."));
        case "replanner":
          return done(plan(way === "right" ? `Follow the reason a person gave: ${said("approve")}` : planText, { files: ["src/loans.js"] }));
        case "reviewer":
          return done({ blocking: [], notes: [], made_up: [] });
        case "checker":
          return done({ checks: [{ name: "hours-listed", source: checkSource(STRICT), point: 1, already: false }], faults: [], notes: [] });
        case "judge": {
          // The second look reads the change: the hours are on the page, so the check was a word short of the page's wording.
          const page = read(dir, "src/page.js");
          const named = ((input.inputs as Inputs).checks as unknown as { name: string }[]).map((c) => c.name);
          const answer = (name: string): { [k: string]: Json } => page.includes("17:00")
            ? { name, verdict: "check-wrong", reason: "The page lists the hours with a comma the check left out.", source: checkSource(HOURS) }
            : { name, verdict: "page-wrong", reason: "The page names the section and lists no hours." };
          return done({ checks: named.map(answer) });
        }
      }
      write(agent.name, ticket, way, dir, planText);
      return done(change("Made the change."));
    },
  };
  return { backend, calls };
}

// What an agent that writes files leaves for each ticket. `plan` is the newest plan's summary.
function write(agent: string, ticket: string, way: Way, dir: string, plan: string): void {
  if (ticket === "BN-13") {
    const sign = way === "right" ? /\b([A-Z]\$)/.exec(plan)?.[1] ?? "$" : "$";
    put(dir, "src/receipt.js", `/** One line of a receipt: the item and what it cost. */\nexport function receiptLine(item) {\n  return \`\${item.name}  ${sign}\${(item.cents / 100).toFixed(2)}\`;\n}\n`);
  } else if (ticket === "BN-14") {
    const name = way === "right" ? /named (\w+)/.exec(plan)?.[1] ?? "findOverdue" : "findOverdue";
    appendFileSync(join(dir, "src/loans.js"), `export function ${name}(loans, today) {\n  return loans.filter((l) => l.due < today).sort((a, b) => (a.due < b.due ? -1 : 1)).map((l) => l.id);\n}\n`);
  } else if (ticket === "BN-15") {
    // The change that was asked for, then a mend that keeps the target branch's total beside it or drops it.
    const both = agent === "mender" && way === "right";
    const count = "order.items.reduce((sum, item) => sum + item.qty, 0)";
    const total = "order.items.reduce((sum, item) => sum + item.cents * item.qty, 0)";
    const line = agent !== "mender" ? "`Order ${order.id}: ${count} ${count === 1 ? \"item\" : \"items\"}`"
      : both ? "`Order ${order.id}: ${count} ${count === 1 ? \"item\" : \"items\"}, total $${(cents / 100).toFixed(2)}`" : "`Order ${order.id}: ${count} ${count === 1 ? \"item\" : \"items\"}`";
    put(dir, "src/summary.js", `export function summary(order) {\n  const count = ${count};\n  const cents = ${total};\n  return ${line};\n}\n`);
    const expect = both ? "Order 42: 3 items, total $12.50" : "Order 42: 3 items";
    put(dir, "test/summary.test.js", `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { summary } from "../src/summary.js";\n\nconst order = { id: 42, items: [{ name: "Tea", cents: 250, qty: 2 }, { name: "Jar", cents: 750, qty: 1 }] };\n\ntest("the summary", () => assert.equal(summary(order), "${expect}"));\n`);
  } else if (ticket === "BN-16") {
    // The docs gate fails on the first change, and the fixer, which is told so, lists the function.
    if (agent === "fixer") appendFileSync(join(dir, "README.md"), "- `slugify`: makes text fit for an address.\n");
    else {
      const body = way === "right" ? 'text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")' : 'text.toLowerCase().split(" ").join("-")';
      appendFileSync(join(dir, "src/text.js"), `export function slugify(text) {\n  return ${body};\n}\n`);
      put(dir, "test/slugify.test.js", 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { slugify } from "../src/text.js";\n\ntest("slugify joins words", () => assert.equal(slugify("The River"), "the-river"));\n');
    }
  } else if (ticket === "BN-17") {
    if (agent === "implementer") {
      const hours = way === "right" ? `<h2>Opening hours</h2><p>${HOURS}</p>` : "<h2>Opening hours</h2>";
      put(dir, "src/page.js", read(dir, "src/page.js").replace("or write to hello@cornershop.example.</p>", `or write to hello@cornershop.example.</p>${hours}`));
    }
  } else if (ticket === "BN-18") {
    if (way === "right") {
      put(dir, "src/cart.js", read(dir, "src/cart.js").replace("sum + line.cents", "sum + line.cents * line.qty"));
      appendFileSync(join(dir, "test/cart.test.js"), 'test("a line counts its quantity", () => assert.equal(total([{ name: "Tea", cents: 250, qty: 2 }]), 500));\n');
    } else appendFileSync(join(dir, "test/cart.test.js"), 'test("a cart of one line", () => assert.equal(total([{ name: "Tea", cents: 250, qty: 1 }]), 250));\n');
  }
}

/**
 * A local executor whose workspaces can start the site and run ticket checks, played: a check passes on a version of the
 * site when the text it looks for is in the page's source. `looks` counts what the browser was asked.
 */
export function browsingExecutor(): Executor & { looks: string[] } {
  const inner = new LocalExecutor();
  const looks: string[] = [];
  return {
    looks,
    async prepare(run): Promise<Workspace> {
      const workspace = await inner.prepare(run);
      const side = run.runId.endsWith("-before") ? "old" : "new";
      return new Proxy(workspace, {
        get(target, key) {
          if (key !== "browse") {
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          }
          return async (request: BrowseRequest): Promise<Browsed> => {
            const page = existsSync(join(workspace.dir, "src/page.js")) ? readFileSync(join(workspace.dir, "src/page.js"), "utf8") : "";
            if (!request.checks) {
              looks.push(`${side}:pictures`);
              return {
                started: true, reason: "", notes: [],
                shots: request.pages.flatMap((p) => (["desktop", "phone"] as const).map((view) => ({
                  page: p.name, view, status: 200, failedHosts: [], offline: false, png: fixture(`${view === "desktop" ? "support" : "phone"}-${side === "old" ? "before" : "after"}`),
                }))),
              };
            }
            const names = request.checks.only ?? request.checks.files.map((f) => f.name);
            looks.push(`${side}:checks ${names.join(",")}`);
            const checks = request.checks.files.filter((f) => names.includes(f.name)).map((f): CheckResult => {
              const wanted = /getByText\("([^"]+)"\)/.exec(f.source)?.[1] ?? "";
              return page.includes(wanted) ? { name: f.name, status: "passed", message: "" } : { name: f.name, status: "failed", message: `expected the page to show "${wanted}"` };
            });
            return { started: true, reason: "", shots: [], notes: [], checks };
          };
        },
      });
    },
  };
}
