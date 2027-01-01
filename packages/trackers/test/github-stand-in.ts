// GitHub, played on this computer: the few REST routes Conveyor uses, holding
// issues, labels, comments and pull requests, and the repository itself served
// by git's own HTTP backend. Both refuse a request without the token.
import { execFileSync, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createPublicKey, createVerify, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export interface StandInIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  /** Who added each label, and when, as the issue's events list them. */
  events?: { event: string; label: { name: string }; actor: { id: number }; created_at: string }[];
  /** What a person wrote has an id, an author and a time; the first tests' plain ones have none. */
  comments: { body: string; author_association: string; id?: number; user?: { id: number }; created_at?: string; updated_at?: string; reactions?: { content: string; user: { id: number }; created_at: string }[] }[];
}

/** The people of the played repository, by login. Conveyor's own token belongs to the bot. */
export const USERS = { bot: 1, alice: 11, mallory: 12, bob: 13 };

export const TOKEN = "github_pat_stand_in_1234567890";
export const REPO = "octo/pilot";

/** The played app: its id, its slug and the bot user GitHub gives what it writes. */
export const APP = { id: 424242, slug: "conveyor-play", botId: 99 };

export interface StandInApp {
  /** The app's public key, PEM: the played GitHub checks every JWT against it. */
  publicKey: string;
  /** Milliseconds an installation token lives; short, to see one renewed. */
  tokenLifeMs: number;
  /** The repositories the app is installed on. */
  installedOn: string[];
  /** Whether the installation has the workflows permission; a token has what its installation had when it was made. */
  workflows?: boolean;
}

export async function standIn(gitRoot: string, app?: StandInApp) {
  /** Installation tokens made, with when each ends. */
  const issued = new Map<string, number>();
  const jwtOk = (header: string | undefined) => {
    const [head, claims, sig] = (header?.replace(/^Bearer /, "") ?? "").split(".");
    if (!app || !head || !claims || !sig) return false;
    const verify = createVerify("RSA-SHA256").update(`${head}.${claims}`);
    if (!verify.verify(createPublicKey(app.publicKey), Buffer.from(sig, "base64url"))) return false;
    const c = JSON.parse(Buffer.from(claims, "base64url").toString());
    return String(c.iss) === String(APP.id) && c.exp * 1000 > Date.now() && c.exp * 1000 - Date.now() <= 10 * 60_000;
  };
  const tokenOk = (header: string | undefined) => {
    if (!app) return header === `Bearer ${TOKEN}`;
    const ends = issued.get(header?.replace(/^Bearer /, "") ?? "");
    return ends !== undefined && ends > Date.now();
  };
  const appApi = (method: string, path: string): [number, unknown] | null => {
    const slug = encodeURIComponent(`${APP.slug}[bot]`);
    if (path === "/app") return [200, { slug: APP.slug, id: APP.id }];
    if (path === `/users/${slug}`) return [200, { id: APP.botId }];
    const where = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(path);
    if (where) return app!.installedOn.includes(where[1]!) ? [200, { id: 777, permissions: { contents: "write", ...(app!.workflows && { workflows: "write" }) } }] : [404, { message: "Not Found" }];
    if (method === "POST" && path === "/app/installations/777/access_tokens") {
      const token = `ghs_${randomBytes(12).toString("hex")}`;
      issued.set(token, Date.now() + app!.tokenLifeMs);
      return [201, { token, expires_at: new Date(Date.now() + app!.tokenLifeMs).toISOString(), permissions: { contents: "write", ...(app!.workflows && { workflows: "write" }) } }];
    }
    return null;
  };
  const issues = new Map<number, StandInIssue>();
  interface PullRecord {
    number: number; title: string; body: string; head: string; base: string; state: "open" | "closed"; merged: boolean;
    comments: StandInIssue["comments"];
    threads: { resolved: boolean; path: string; line: number; association: string; login: string; body: string }[];
    /** What GitHub calls its merge state; `state.mergeableState` when not set. */
    mergeableState?: string;
    /** GitHub's auto-merge, when it is on: the method and the head it was turned on for. */
    autoMerge?: { method: string; head: string } | null;
  }
  const pulls: PullRecord[] = [];
  /** Checks of Actions by commit; a commit not named has none. */
  const checks = new Map<string, { id: number; name: string; log: string; conclusion: string }[]>();
  const leaked: string[] = [];
  const bare = join(gitRoot, "pilot.git");
  const sh = (...args: string[]) => execFileSync("git", ["-C", bare, ...args], { encoding: "utf8" }).trim();
  const writes: string[] = [];
  /** The repository's own labels, which an issue's label must be one of to be offered to a person. */
  const labels = new Set<string>();
  /** Every API request, by path. */
  const asked: string[] = [];
  /** Set to lose the repository, as a token without access to it does: every route answers 404. */
  const state = { lost: false, staleList: null as number[] | null, refuseLabels: false, refuseChecks: false, refuseThreads: false, /** Another writer moves the pictures' branch just before the next update of it, which is refused. */ raceOnce: false,
    /** What GitHub calls a pull request's merge state; "blocked" plays a branch that requires checks not yet passed. */
    mergeableState: "clean",
    /** GitHub's message when it refuses to turn auto-merge on, as when the repository does not allow it. */
    refuseAutoMerge: null as string | null };
  /** The auto-merge mutations, in order: `enable <number>` and `disable <number>`. */
  const mutations: string[] = [];
  let url = "";
  let nextComment = 1000;

  const issue = (number: number, title: string, body: string, labels: string[] = ["conveyor:ready"]) => {
    const made: StandInIssue = { number, title, body, state: "open", labels: [...labels], comments: [] };
    issues.set(number, made);
    return made;
  };
  /** A person's comment. `at` is when they wrote it, `edited` that they changed it afterwards. */
  const say = (i: StandInIssue, login: keyof typeof USERS, body: string, options: { at?: number; edited?: boolean; trusted?: boolean } = {}) => {
    const at = new Date(Math.floor((options.at ?? Date.now()) / 1000) * 1000).toISOString();
    i.comments.push({
      body, author_association: options.trusted ? "MEMBER" : "NONE", id: nextComment++, user: { id: USERS[login] }, created_at: at,
      updated_at: options.edited ? new Date(Date.parse(at) + 60_000).toISOString() : at,
    });
  };
  const issueJson = (i: StandInIssue) => ({
    number: i.number, title: i.title, body: i.body, state: i.state, labels: i.labels.map((name) => ({ name })), author_association: "OWNER",
  });
  const headOf = (p: PullRecord) => { try { return sh("rev-parse", `refs/heads/${p.head}`); } catch { return undefined; } };
  const pullJson = (p: PullRecord) => ({
    number: p.number, html_url: `${url}/${REPO}/pull/${p.number}`, title: p.title, body: p.body,
    head: { ref: p.head, sha: headOf(p) }, base: { ref: p.base }, state: p.state, merged_at: p.merged ? "2026-01-01T00:00:00Z" : null,
    node_id: `PR_${p.number}`, mergeable: true, mergeable_state: p.mergeableState ?? state.mergeableState, auto_merge: p.autoMerge ? { merge_method: p.autoMerge.method.toLowerCase() } : null,
  });

  /** Every commit made through the git data routes: its message, and whether it has a parent. */
  const dataCommits: { sha: string; message: string; parents: string[] }[] = [];
  /** A read whose failure is an answer, not noise. */
  const quiet = (...args: string[]) => execFileSync("git", ["-C", bare, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const raw = (input: Buffer | string | undefined, ...args: string[]) =>
    execFileSync("git", ["-C", bare, ...args], { encoding: "utf8", input, env: { ...process.env, GIT_AUTHOR_NAME: "conveyor-play[bot]", GIT_AUTHOR_EMAIL: "bot@example.com", GIT_COMMITTER_NAME: "conveyor-play[bot]", GIT_COMMITTER_EMAIL: "bot@example.com" } }).trim();

  /** GitHub's git data and contents routes, which hold the pictures' branch: blobs, trees, commits, refs, and a file at a ref. */
  function gitData(method: string, rest: string, query: URLSearchParams, body: any): [number, unknown] | null {
    const missing: [number, unknown] = [404, { message: "Not Found" }];
    const ref = /^\/git\/ref\/(heads\/.+)$/.exec(rest);
    if (ref && method === "GET") {
      try { return [200, { object: { sha: quiet("rev-parse", "--verify", `refs/${ref[1]}`) } }]; } catch { return missing; }
    }
    const commit = /^\/git\/commits\/([0-9a-f]{40})$/.exec(rest);
    if (commit && method === "GET") {
      try { return [200, { tree: { sha: quiet("rev-parse", `${commit[1]}^{tree}`) } }]; } catch { return missing; }
    }
    if (rest === "/git/blobs" && method === "POST") {
      return [201, { sha: raw(Buffer.from(body.content, body.encoding === "base64" ? "base64" : "utf8"), "hash-object", "-w", "--stdin") }];
    }
    if (rest === "/git/trees" && method === "POST") {
      const index = join(gitRoot, `index-${randomBytes(4).toString("hex")}`);
      const env = { ...process.env, GIT_INDEX_FILE: index };
      try {
        if (body.base_tree) execFileSync("git", ["-C", bare, "read-tree", body.base_tree], { env });
        for (const entry of body.tree) execFileSync("git", ["-C", bare, "update-index", "--add", "--cacheinfo", `${entry.mode},${entry.sha},${entry.path}`], { env });
        return [201, { sha: execFileSync("git", ["-C", bare, "write-tree"], { env, encoding: "utf8" }).trim() }];
      } finally { rmSync(index, { force: true }); }
    }
    if (rest === "/git/commits" && method === "POST") {
      const made = raw(undefined, "commit-tree", body.tree, ...body.parents.flatMap((p: string) => ["-p", p]), "-m", body.message);
      dataCommits.push({ sha: made, message: body.message, parents: body.parents });
      return [201, { sha: made }];
    }
    if (rest === "/git/refs" && method === "POST") {
      if (sh("for-each-ref", body.ref)) return [422, { message: "Reference already exists" }];
      sh("update-ref", body.ref, body.sha);
      return [201, {}];
    }
    const patch = /^\/git\/refs\/(heads\/.+)$/.exec(rest);
    if (patch && method === "PATCH") {
      let old: string;
      try { old = quiet("rev-parse", "--verify", `refs/${patch[1]}`); } catch { return missing; }
      if (state.raceOnce) {
        state.raceOnce = false;
        sh("update-ref", `refs/${patch[1]}`, raw(undefined, "commit-tree", `${old}^{tree}`, "-p", old, "-m", "another writer"));
        return [422, { message: "Update is not a fast forward" }];
      }
      try { quiet("merge-base", "--is-ancestor", old, body.sha); } catch { return [422, { message: "Update is not a fast forward" }]; }
      sh("update-ref", `refs/${patch[1]}`, body.sha);
      return [200, {}];
    }
    const file = /^\/contents\/(.+)$/.exec(rest);
    if (file && method === "GET") {
      try { quiet("cat-file", "-e", `${query.get("ref")}:${decodeURIComponent(file[1]!)}`); return [200, { type: "file" }]; } catch { return missing; }
    }
    return null;
  }

  function api(method: string, path: string, query: URLSearchParams, body: any): [number, unknown] {
    asked.push(path);
    const missing: [number, unknown] = [404, { message: "Not Found" }];
    const user = /^\/users\/([A-Za-z0-9-]+)$/.exec(path);
    if (user) return Object.hasOwn(USERS, user[1]!) ? [200, { id: USERS[user[1] as keyof typeof USERS] }] : missing;
    if (path === "/graphql") {
      // The two mutations as GitHub documents them; a refusal is an `errors` array. Their wording is hand-written, not GitHub's answer.
      const mutation = /(enable|disable)PullRequestAutoMerge/.exec(body.query);
      if (mutation) {
        const input = body.variables.input;
        const pull = pulls.find((p) => `PR_${p.number}` === input.pullRequestId);
        const refuse = (message: string): [number, unknown] => [200, { errors: [{ message }] }];
        if (!pull) return refuse("Could not resolve to a node");
        if (mutation[1] === "disable") {
          pull.autoMerge = null;
          mutations.push(`disable ${pull.number}`);
          return [200, { data: { disablePullRequestAutoMerge: { clientMutationId: null } } }];
        }
        if (state.refuseAutoMerge) return refuse(state.refuseAutoMerge);
        if ((pull.mergeableState ?? state.mergeableState) === "clean") return refuse("Pull request is in clean status");
        if (input.expectedHeadOid !== headOf(pull)) return refuse("Head sha didn't match expected head sha");
        pull.autoMerge = { method: input.mergeMethod, head: input.expectedHeadOid };
        mutations.push(`enable ${pull.number}`);
        return [200, { data: { enablePullRequestAutoMerge: { clientMutationId: null } } }];
      }
      if (state.refuseThreads) return [502, { message: "Server Error" }];
      const pull = pulls.find((p) => p.number === body.variables.number);
      if (!pull) return [200, { errors: [{ message: "Could not resolve to a PullRequest" }] }];
      const nodes = pull.threads.map((t) => ({
        isResolved: t.resolved, path: t.path, line: t.line,
        comments: { nodes: [{ body: t.body, authorAssociation: t.association, author: { login: t.login } }] },
      }));
      return [200, { data: { repository: { pullRequest: { reviewThreads: { nodes } } } } }];
    }
    if (state.lost || !path.startsWith(`/repos/${REPO}`)) return missing;
    const rest = path.slice(`/repos/${REPO}`.length);
    if (method !== "GET") writes.push(`${method} ${rest}`);
    const page = <T>(all: T[]) => all.slice((Number(query.get("page") ?? 1) - 1) * 100).slice(0, 100);
    if (rest === "") return [200, { default_branch: "main" }];
    const data = gitData(method, rest, query, body);
    if (data) return data;
    if (rest === "/issues") {
      const wanted = query.get("labels")!;
      const listed = state.staleList
        ? state.staleList.map((n) => issues.get(n)!)
        : [...issues.values()].filter((i) => i.state === query.get("state") && i.labels.includes(wanted));
      return [200, page(listed.map(issueJson))];
    }
    if (rest === "/labels") return labels.add(body.name), [201, { name: body.name }];
    const label = /^\/labels\/(.+)$/.exec(rest);
    if (label) return labels.has(decodeURIComponent(label[1]!)) ? [200, {}] : missing;
    const commits = /^\/pulls\/(\d+)\/commits$/.exec(rest);
    if (commits) {
      const pull = pulls.find((p) => p.number === Number(commits[1]));
      if (!pull) return missing;
      const lines = sh("log", "--reverse", "--format=%H %ae", `${pull.base}..${pull.head}`).split("\n").filter(Boolean);
      return [200, lines.map((l) => ({ sha: l.split(" ")[0], commit: { author: { email: l.split(" ")[1] } } }))];
    }
    const reacted = /^\/issues\/comments\/(\d+)\/reactions$/.exec(rest);
    if (reacted) {
      const found = [...issues.values()].flatMap((i) => i.comments).find((c) => c.id === Number(reacted[1]));
      return found ? [200, page(found.reactions ?? [])] : missing;
    }
    const runs = /^\/commits\/([0-9a-f]{40})\/check-runs$/.exec(rest);
    if (runs) {
      if (state.refuseChecks) return [403, { message: "Resource not accessible by personal access token" }];
      const found = checks.get(runs[1]!) ?? [];
      return [200, { check_runs: found.map((c) => ({ id: c.id, name: c.name, conclusion: c.conclusion, output: { title: c.name, summary: "see the log" } })) }];
    }
    const job = /^\/actions\/jobs\/(\d+)\/logs$/.exec(rest);
    if (job) return [302, { location: `${url}/blob/${job[1]}` }];
    const events = /^\/issues\/(\d+)\/events$/.exec(rest);
    if (events) return issues.has(Number(events[1])) ? [200, page(issues.get(Number(events[1]))!.events ?? [])] : missing;
    const one = /^\/issues\/(\d+)(\/comments|\/labels(?:\/(.+))?)?$/.exec(rest);
    const asPull = one && !issues.has(Number(one[1])) ? pulls.find((p) => p.number === Number(one[1])) : undefined;
    if (one && asPull && one[2] === "/comments") {
      if (method === "GET") return [200, page(asPull.comments)];
      const at = new Date().toISOString();
      asPull.comments.push({ body: body.body, author_association: "OWNER", id: nextComment++, user: { id: app ? APP.botId : USERS.bot }, created_at: at, updated_at: at });
      return [201, {}];
    }
    if (one) {
      const found = issues.get(Number(one[1]));
      if (!found) return missing;
      if (!one[2]) {
        if (method === "PATCH" && body.state === "closed") found.state = "closed";
        return [200, issueJson(found)];
      }
      if (one[2] === "/comments") {
        if (method === "GET") return [200, page(found.comments)];
        const at = new Date().toISOString();
        found.comments.push({ body: body.body, author_association: "OWNER", id: nextComment++, user: { id: app ? APP.botId : USERS.bot }, created_at: at, updated_at: at });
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
    const onePull = /^\/pulls\/(\d+)(\/merge)?$/.exec(rest);
    const found = onePull && pulls.find((p) => p.number === Number(onePull[1]));
    if (onePull && !found) return missing;
    if (found && !onePull![2] && method === "GET") return [200, pullJson(found)];
    if (found && onePull![2] && method === "PUT") {
      if (body.sha && body.sha !== headOf(found)) return [409, { message: "Head branch was modified. Review and try the merge again." }];
      if ((found.mergeableState ?? state.mergeableState) === "blocked") return [405, { message: "Required status check \"check\" is expected." }];
      found.merged = true;
      found.state = "closed";
      return [200, { merged: true, message: "Pull Request successfully merged" }];
    }
    if (rest === "/pulls" && method === "GET" && !query.get("head")) {
      return [200, pulls.filter((p) => query.get("state") === "all" || p.state === query.get("state")).reverse().map(pullJson)];
    }
    if (rest === "/pulls" && method === "GET") {
      const [, branch] = query.get("head")!.split(":");
      return [200, pulls.filter((p) => p.head === branch).reverse().map(pullJson)];
    }
    if (rest === "/pulls") {
      if (pulls.some((p) => p.head === body.head)) return [422, { message: "A pull request already exists" }];
      const made: PullRecord = {
        number: 100 + pulls.length, title: body.title, body: body.body, head: body.head, base: body.base, state: "open", merged: false, comments: [], threads: [],
      };
      pulls.push(made);
      return [201, pullJson(made)];
    }
    return missing;
  }

  function gitHttp(request: IncomingMessage, response: ServerResponse, path: string, query: string) {
    const basic = /^Basic (.*)$/.exec(request.headers.authorization ?? "");
    const given = basic ? Buffer.from(basic[1]!, "base64").toString().replace(/^x-access-token:/, "") : "";
    if (!tokenOk(`Bearer ${given}`)) return void response.writeHead(401, { "www-authenticate": "Basic" }).end();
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
    // A signed address of a log: it takes no token, and one sent to it is recorded.
    const blob = /^\/blob\/(\d+)$/.exec(pathname);
    if (blob) {
      if (request.headers.authorization) leaked.push(pathname);
      const log = [...checks.values()].flat().find((c) => c.id === Number(blob[1]))?.log ?? "";
      return void response.writeHead(200, { "content-type": "text/plain" }).end(log);
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      // GitHub answers a user's page with 401 to an app's signed token (a bad credential) and with 200 to nobody.
      const user = pathname.startsWith("/users/");
      const jwt = app && !user && jwtOk(request.headers.authorization) ? appApi(request.method!, pathname)
        : app && user && !request.headers.authorization ? appApi(request.method!, pathname) : null;
      const [status, answer] = jwt ?? (tokenOk(request.headers.authorization)
        ? api(request.method!, pathname, searchParams, chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined)
        : [401, { message: "Bad credentials" }]);
      if (status === 302) return void response.writeHead(302, { location: (answer as { location: string }).location }).end();
      response.writeHead(status as number, { "content-type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  // The client closes idle connections. Were the server to, a test process that stalls past the 5 seconds node allows would
  // send its next request on a closed one: that poll fails, and the run stays "waiting".
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    options: { repository: REPO, ...(app ? {} : { token: TOKEN }), api: url, remote: `${url}/git/pilot.git`, web: url },
    issued,
    dataCommits,
    issues, issue, say, pulls, writes, labels, asked, state, leaked, mutations,
    /** A person puts a label on the issue, which the issue's events then say. */
    addLabel: (i: StandInIssue, login: keyof typeof USERS, name: string, at = Date.now()) => {
      i.labels = [...new Set([...i.labels, name])];
      (i.events ??= []).push({ event: "labeled", label: { name }, actor: { id: USERS[login] }, created_at: new Date(Math.floor(at / 1000) * 1000).toISOString() });
    },
    /** A person's reaction to the comment that holds this text, at `at`. */
    react: (i: StandInIssue, holds: string, login: keyof typeof USERS, content = "+1", at = Date.now()) => {
      const found = i.comments.findLast((c) => c.body.includes(holds))!;
      (found.reactions ??= []).push({ content, user: { id: USERS[login] }, created_at: new Date(Math.floor(at / 1000) * 1000).toISOString() });
    },
    /** The comment that holds this text is changed afterwards. */
    edit: (i: StandInIssue, holds: string) => {
      const found = i.comments.findLast((c) => c.body.includes(holds))!;
      found.updated_at = new Date(Date.parse(found.created_at!) + 60_000).toISOString();
    },
    /** A person's comment on the pull request itself. */
    sayOnChange: (n: number, login: keyof typeof USERS, body: string) => {
      const at = new Date().toISOString();
      pulls.find((p) => p.number === n)!.comments.push({ body, author_association: "NONE", id: nextComment++, user: { id: USERS[login] }, created_at: at, updated_at: at });
    },
    /** A review comment. A reviewer who is a member of the repository is trusted; anyone else is not. */
    thread: (n: number, thread: { login: "bob" | "mallory"; body: string; path?: string; line?: number; resolved?: boolean }) => {
      pulls.find((p) => p.number === n)!.threads.push({
        resolved: thread.resolved ?? false, path: thread.path ?? "src/slug.js", line: thread.line ?? 2, login: thread.login,
        association: thread.login === "bob" ? "MEMBER" : "NONE", body: thread.body,
      });
    },
    /** Checks that failed on a commit. */
    failChecks: (sha: string, failed: { name: string; log: string }[]) =>
      void checks.set(sha, failed.map((f, i) => ({ id: 5000 + checks.size * 10 + i, name: f.name, log: f.log, conclusion: "failure" }))),
    finish: (n: number, how: "merged" | "closed") => {
      const pull = pulls.find((p) => p.number === n)!;
      pull.state = "closed";
      pull.merged = how === "merged";
    },
    /** What is in the played repository. */
    git: sh,
    /** A file's bytes as git holds them, undecoded. */
    raw: (spec: string) => execFileSync("git", ["-C", bare, "cat-file", "blob", spec]),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
