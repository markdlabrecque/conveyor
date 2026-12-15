// A gate's test report, read as data. The run wrote the file, so nothing in it is
// trusted: sizes are capped, nothing is expanded or fetched, and a tag the
// report invents can only change what it says about itself.

export type TestStatus = "passed" | "failed" | "skipped";

export interface TestReport {
  tests: { [id: string]: TestStatus };
  /** Why a failed test failed, cut short. */
  messages: { [id: string]: string };
  /** The report held more tests than are kept. */
  truncated: boolean;
}

export const MAX_TESTS = 20_000;
const NAME_LIMIT = 300;
const MESSAGE_LIMIT = 600;

const ENTITIES: { [name: string]: string } = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-z]+);/g, (whole, name: string) => {
    if (name[0] !== "#") return ENTITIES[name] ?? whole;
    const code = name[1] === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

/** One line of plain text: no control characters, and no more than `limit` characters. */
function plain(text: string, limit: number, lines = false): string {
  const cleaned = text.replace(lines ? /[^\S\n]+/g : /\s+/g, " ").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit - 1)}…` : cleaned;
}

function attributes(text: string): { [name: string]: string } {
  const out: { [name: string]: string } = {};
  for (const m of text.matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]!] = decode(m[2] ?? m[3] ?? "");
  return out;
}

/** The tests of a JUnit XML report, or null when it holds none. */
export function parseJunit(xml: string): TestReport | null {
  // CDATA text becomes plain text, so that what it holds is never read as a tag.
  const text = xml
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, body: string) => body.replace(/&/g, "&amp;").replace(/</g, "&lt;"));
  const report: TestReport = { tests: {}, messages: {}, truncated: false };
  const tag = /<(\/?)(testcase|failure|error|skipped)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let current: { id: string; status: TestStatus; message: string } | null = null;
  let count = 0;

  const finish = () => {
    if (!current) return;
    if (count >= MAX_TESTS) report.truncated = true;
    else {
      let id = current.id;
      for (let n = 2; id in report.tests; n++) id = `${current.id} #${n}`;
      report.tests[id] = current.status;
      if (current.status === "failed" && current.message) report.messages[id] = current.message;
      count++;
    }
    current = null;
  };

  for (let m = tag.exec(text); m; m = tag.exec(text)) {
    const [, closing, name, rest = ""] = m;
    const selfClosing = rest.trimEnd().endsWith("/");
    if (name === "testcase") {
      if (closing) { finish(); continue; }
      finish();
      const a = attributes(rest);
      const label = plain(a.name ?? "", NAME_LIMIT);
      if (!label) continue;
      current = { id: a.classname ? `${plain(a.classname, NAME_LIMIT)} > ${label}` : label, status: "passed", message: "" };
      if (selfClosing) finish();
    } else if (!closing && current) {
      if (name === "skipped") { if (current.status !== "failed") current.status = "skipped"; continue; }
      current.status = "failed";
      const a = attributes(rest);
      let body = "";
      if (!selfClosing) {
        const end = text.indexOf(`</${name}>`, tag.lastIndex);
        body = end < 0 ? "" : text.slice(tag.lastIndex, end);
        if (end >= 0) tag.lastIndex = end + name!.length + 3;
      }
      const stack = decode(body.replace(/<[^>]*>/g, ""));
      current.message ||= plain(a.message || stack.trim().split("\n")[0] || "", MESSAGE_LIMIT);
    }
  }
  finish();
  return Object.keys(report.tests).length ? report : null;
}

/** The ids that differ between a gate's report at baseline and now. */
export interface TestComparison {
  /** Failing now, and not failing at baseline: passed there, or not there at all. */
  newFailures: string[];
  /** Failing now and at baseline. */
  preexisting: string[];
  /** In the baseline report and not in this one. */
  removed: string[];
  /** Skipped now and not skipped at baseline. */
  newlySkipped: string[];
}

export function compareTests(baseline: { [id: string]: TestStatus }, now: { [id: string]: TestStatus }): TestComparison {
  const ids = Object.keys(now).sort();
  return {
    newFailures: ids.filter((id) => now[id] === "failed" && baseline[id] !== "failed"),
    preexisting: ids.filter((id) => now[id] === "failed" && baseline[id] === "failed"),
    removed: Object.keys(baseline).filter((id) => !(id in now)).sort(),
    newlySkipped: ids.filter((id) => now[id] === "skipped" && id in baseline && baseline[id] !== "skipped"),
  };
}
