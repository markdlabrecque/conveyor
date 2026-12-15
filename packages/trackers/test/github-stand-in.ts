// GitHub, played on this computer: the few REST routes Foundry uses, holding
// issues, labels, comments and pull requests, and the repository itself served
// by git's own HTTP backend. Both refuse a request without the token.
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export interface StandInIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  /** What a person wrote has an id, an author and a time; the first tests' plain ones have none. */
  comments: { body: string; author_association: string; id?: number; user?: { id: number }; created_at?: string; updated_at?: string }[];
}

/** The people of the played repository, by login. Foundry's own token belongs to the bot. */
export const USERS = { bot: 1, alice: 11, mallory: 12 };

export const TOKEN = "github_pat_stand_in_1234567890";
export const REPO = "octo/pilot";

export async function standIn(gitRoot: string) {
  const issues = new Map<number, StandInIssue>();
  const pulls: { number: number; title: string; body: string; head: string; base: string }[] = [];
  const writes: string[] = [];
  /** Set to lose the repository, as a token without access to it does: every route answers 404. */
  const state = { lost: false, staleList: null as number[] | null, refuseLabels: false };
  let url = "";
  let nextComment = 1000;

  const issue = (number: number, title: string, body: string, labels: string[] = ["foundry:ready"]) => {
    const made: StandInIssue = { number, title, body, state: "open", labels: [...labels], comments: [] };
    issues.set(number, made);
    return made;
  };
  /** A person's comment. `at` is when they wrote it, `edited` that they changed it afterwards. */
  const say = (i: StandInIssue, login: keyof typeof USERS, body: string, options: { at?: number; edited?: boolean } = {}) => {
    const at = new Date(Math.floor((options.at ?? Date.now()) / 1000) * 1000).toISOString();
    i.comments.push({
      body, author_association: "NONE", id: nextComment++, user: { id: USERS[login] }, created_at: at,
      updated_at: options.edited ? new Date(Date.parse(at) + 60_000).toISOString() : at,
    });
  };
  const issueJson = (i: StandInIssue) => ({
    number: i.number, title: i.title, body: i.body, state: i.state, labels: i.labels.map((name) => ({ name })), author_association: "OWNER",
  });
  const pullJson = (p: (typeof pulls)[number]) => ({
    number: p.number, html_url: `${url}/${REPO}/pull/${p.number}`, title: p.title, body: p.body, head: { ref: p.head }, base: { ref: p.base },
  });

  function api(method: string, path: string, query: URLSearchParams, body: any): [number, unknown] {
    const missing: [number, unknown] = [404, { message: "Not Found" }];
    const user = /^\/users\/([A-Za-z0-9-]+)$/.exec(path);
    if (user) return Object.hasOwn(USERS, user[1]!) ? [200, { id: USERS[user[1] as keyof typeof USERS] }] : missing;
    if (state.lost || !path.startsWith(`/repos/${REPO}`)) return missing;
    const rest = path.slice(`/repos/${REPO}`.length);
    if (method !== "GET") writes.push(`${method} ${rest}`);
    const page = <T>(all: T[]) => all.slice((Number(query.get("page") ?? 1) - 1) * 100).slice(0, 100);
    if (rest === "") return [200, { default_branch: "main" }];
    if (rest === "/issues") {
      const wanted = query.get("labels")!;
      const listed = state.staleList
        ? state.staleList.map((n) => issues.get(n)!)
        : [...issues.values()].filter((i) => i.state === query.get("state") && i.labels.includes(wanted));
      return [200, page(listed.map(issueJson))];
    }
    const one = /^\/issues\/(\d+)(\/comments|\/labels(?:\/(.+))?)?$/.exec(rest);
    if (one) {
      const found = issues.get(Number(one[1]));
      if (!found) return missing;
      if (!one[2]) return [200, issueJson(found)];
      if (one[2] === "/comments") {
        if (method === "GET") return [200, page(found.comments)];
        const at = new Date().toISOString();
        found.comments.push({ body: body.body, author_association: "OWNER", id: nextComment++, user: { id: USERS.bot }, created_at: at, updated_at: at });
        return [201, {}];
      }
      if (state.refuseLabels) return [502, { message: "Server Error" }];
      if (method === "POST") {
        found.labels = [...new Set([...found.labels, ...body.labels])];
        return [200, []];
      }
      const name = decodeURIComponent(one[3]!);
      if (!found.labels.includes(name)) return [404, { message: "Label does not exist" }];
      found.labels = found.labels.filter((l) => l !== name);
      return [200, []];
    }
    if (rest === "/pulls" && method === "GET") {
      const [, branch] = query.get("head")!.split(":");
      return [200, pulls.filter((p) => p.head === branch).reverse().map(pullJson)];
    }
    if (rest === "/pulls") {
      if (pulls.some((p) => p.head === body.head)) return [422, { message: "A pull request already exists" }];
      const made = { number: 100 + pulls.length, title: body.title, body: body.body, head: body.head, base: body.base };
      pulls.push(made);
      return [201, pullJson(made)];
    }
    return missing;
  }

  function gitHttp(request: IncomingMessage, response: ServerResponse, path: string, query: string) {
    const expected = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;
    if (request.headers.authorization !== expected) return void response.writeHead(401, { "www-authenticate": "Basic" }).end();
    const child = spawn("git", ["http-backend"], {
      env: {
        ...process.env, GIT_PROJECT_ROOT: gitRoot, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "x-access-token", PATH_INFO: path,
        QUERY_STRING: query, REQUEST_METHOD: request.method!, CONTENT_TYPE: request.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "", HTTP_GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
      },
    });
    request.pipe(child.stdin);
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("close", () => {
      const out = Buffer.concat(chunks);
      const end = out.indexOf("\r\n\r\n");
      const headers = Object.fromEntries(out.subarray(0, end).toString().split("\r\n").map((line) => line.split(/: (.*)/s).slice(0, 2)));
      const status = Number.parseInt(headers.Status ?? "200", 10);
      delete headers.Status;
      response.writeHead(status, headers).end(out.subarray(end + 4));
    });
  }

  const server = createServer((request, response) => {
    const { pathname, searchParams, search } = new URL(request.url!, "http://stand-in");
    if (pathname.startsWith("/git/")) return gitHttp(request, response, pathname.slice(4), search.slice(1));
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const [status, answer] = request.headers.authorization === `Bearer ${TOKEN}`
        ? api(request.method!, pathname, searchParams, chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined)
        : [401, { message: "Bad credentials" }];
      response.writeHead(status as number, { "content-type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    options: { repository: REPO, token: TOKEN, api: url, remote: `${url}/git/pilot.git` },
    issues, issue, say, pulls, writes, state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
