// GitLab, played on this computer: the few REST v4 routes Conveyor uses - issues,
// notes, project members and merge requests - and the repository itself served
// by git's own HTTP backend. Both refuse a request without the token.
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export interface StandInIssue {
  iid: number;
  title: string;
  description: string;
  state: "opened" | "closed";
  labels: string[];
  /** The users the issue is assigned to, as the last assignee change set them. */
  assignees?: number[];
  /** Who added each label, and when, as the issue's resource label events list them. */
  labelEvents?: { action: string; label: { name: string }; user: { id: number }; created_at: string }[];
  notes: { body: string; system: boolean; author: { id: number }; id?: number; created_at?: string; updated_at?: string; awards?: { name: string; user: { id: number }; created_at: string }[] }[];
}

/** The people of the played project, by login. Conveyor's own token belongs to the bot. */
export const USERS = { bot: 1, alice: 2, mallory: 3, bob: 4 };

export const TOKEN = "glpat-stand-in-1234567890";
export const PROJECT = "team/sub/pilot";
/** Member 1 is a maintainer, member 2 a reporter and member 4 a developer; user 3 is not a member. */
const LEVELS = new Map([[1, 40], [2, 20], [4, 30]]);

/**
 * `projects` are more project paths played beside PROJECT, each with issues, notes, labels, merge requests and uploads
 * of its own, and a repository served from `<gitRoot>/<last part of the path>.git`.
 */
export async function standIn(gitRoot: string, projects: string[] = []) {
  interface MergeRecord {
    /** The project the merge request is in; PROJECT when not set. */
    path?: string;
    iid: number; title: string; description: string; source_branch: string; target_branch: string; state: "opened" | "closed" | "merged";
    notes: StandInIssue["notes"];
    discussions: { resolved: boolean; path: string; line: number; author: number; body: string }[];
  }
  const spaceOf = (path: string) => {
    const bare = join(gitRoot, `${path.split("/").at(-1)}.git`);
    return {
      path, issues: new Map<number, StandInIssue>(), merges: [] as MergeRecord[], labels: new Set<string>(),
      uploads: new Map<string, { name: string; bytes: Buffer }>(),
      sh: (...args: string[]) => execFileSync("git", ["-C", bare, ...args], { encoding: "utf8" }).trim(),
    };
  };
  const spaces = new Map([PROJECT, ...projects].map((path) => [path, spaceOf(path)]));
  const { issues, merges, labels, uploads, sh } = spaces.get(PROJECT)!;
  /** Pipelines by commit: failed jobs with their logs. */
  const pipelines = new Map<string, { id: number; jobs: { id: number; name: string; log: string }[] }>();
  const state = { lost: false, refuseChecks: false, refuseThreads: false, refuseUpload: null as RegExp | null };
  /** Answers to the next requests that would open a merge request, in order, in place of opening it. */
  const refusals: [number, unknown][] = [];
  /** Every API request, by path. */
  const asked: string[] = [];
  let url = "";
  let nextNote = 1000;

  const issue = (iid: number, title: string, description: string, labels: string[] = ["conveyor:ready"], path = PROJECT) => {
    const made: StandInIssue = { iid, title, description, state: "opened", labels: [...labels], notes: [] };
    spaces.get(path)!.issues.set(iid, made);
    return made;
  };
  /** A person's note. `at` is when they wrote it, `edited` that they changed it afterwards. */
  const say = (i: StandInIssue, login: keyof typeof USERS, body: string, options: { at?: number; edited?: boolean; trusted?: boolean } = {}) => {
    const at = new Date(Math.floor((options.at ?? Date.now()) / 1000) * 1000).toISOString();
    i.notes.push({
      body, system: false, author: { id: USERS[login] }, id: nextNote++, created_at: at,
      updated_at: options.edited ? new Date(Date.parse(at) + 60_000).toISOString() : at,
    });
  };
  const shaOf = (m: MergeRecord) => { try { return spaces.get(m.path ?? PROJECT)!.sh("rev-parse", `refs/heads/${m.source_branch}`); } catch { return undefined; } };
  const mergeJson = (m: MergeRecord) => ({
    iid: m.iid, title: m.title, description: m.description, source_branch: m.source_branch, target_branch: m.target_branch, state: m.state,
    sha: shaOf(m), web_url: `${url}/${m.path ?? PROJECT}/-/merge_requests/${m.iid}`,
  });

  function api(method: string, path: string, query: URLSearchParams, body: any): [number, unknown] {
    asked.push(path);
    const missing: [number, unknown] = [404, { message: "404 Not found" }];
    if (path === "/api/v4/users") {
      const login = query.get("username") ?? "";
      return [200, Object.hasOwn(USERS, login) ? [{ id: USERS[login as keyof typeof USERS], username: login }] : []];
    }
    const below = (s: { path: string }) => `/api/v4/projects/${encodeURIComponent(s.path)}`;
    const space = [...spaces.values()].find((s) => path === below(s) || path.startsWith(`${below(s)}/`));
    if (state.lost || !space) return missing;
    const { issues, merges, labels, sh } = space;
    const base = below(space);
    const rest = path.slice(base.length);
    const page = <T>(all: T[]) => all.slice((Number(query.get("page") ?? 1) - 1) * 100).slice(0, 100);
    if (rest === "") return [200, { default_branch: "main" }];
    if (rest === "/labels") return labels.add(body.name), [201, { name: body.name }];
    const label = /^\/labels\/(.+)$/.exec(rest);
    if (label) return labels.has(decodeURIComponent(label[1]!)) ? [200, {}] : missing;
    const member = /^\/members\/all\/(\d+)$/.exec(rest);
    if (member) {
      const level = LEVELS.get(Number(member[1]));
      return level ? [200, { access_level: level }] : missing;
    }
    if (rest === "/issues") {
      const wanted = query.get("labels")!;
      return [200, page([...issues.values()].filter((i) => i.state === query.get("state") && i.labels.includes(wanted)))];
    }
    const awarded = /^\/(issues|merge_requests)\/(\d+)\/notes\/(\d+)\/award_emoji$/.exec(rest);
    if (awarded) {
      const owner = awarded[1] === "issues" ? issues.get(Number(awarded[2])) : merges.find((m) => m.iid === Number(awarded[2]));
      const found = owner?.notes.find((n) => n.id === Number(awarded[3]));
      return found ? [200, page(found.awards ?? [])] : missing;
    }
    const events = /^\/issues\/(\d+)\/resource_label_events$/.exec(rest);
    if (events) return issues.has(Number(events[1])) ? [200, page(issues.get(Number(events[1]))!.labelEvents ?? [])] : missing;
    const one = /^\/issues\/(\d+)(\/notes)?$/.exec(rest);
    if (one) {
      const found = issues.get(Number(one[1]));
      if (!found) return missing;
      if (one[2]) {
        if (method === "GET") return [200, page(found.notes)];
        const at = new Date().toISOString();
        found.notes.push({ body: body.body, system: false, author: { id: USERS.bot }, id: nextNote++, created_at: at, updated_at: at });
        return [201, {}];
      }
      if (method === "PUT") {
        const split = (s: string) => s.split(",").filter(Boolean);
        // A scoped label (`stage::review`) is added beside the others of its scope, as seen on git.affinitybridge.com.
        found.labels = [...new Set([...found.labels.filter((l) => !split(body.remove_labels ?? "").includes(l)), ...split(body.add_labels ?? "")])];
        if (body.state_event === "close") found.state = "closed";
        if (body.assignee_ids) found.assignees = body.assignee_ids;
      }
      return [200, found];
    }
    const mr = /^\/merge_requests\/(\d+)\/(discussions|notes|pipelines|commits)$/.exec(rest);
    if (mr) {
      const found = merges.find((m) => m.iid === Number(mr[1]));
      if (!found) return missing;
      if (mr[2] === "notes") {
        if (method === "GET") return [200, page(found.notes)];
        const at = new Date().toISOString();
        found.notes.push({ body: body.body, system: false, author: { id: USERS.bot }, id: nextNote++, created_at: at, updated_at: at });
        return [201, {}];
      }
      if (mr[2] === "discussions") {
        if (state.refuseThreads) return [502, { message: "502 Bad Gateway" }];
        return [200, found.discussions.map((d) => ({
          notes: [{ system: false, resolvable: true, resolved: d.resolved, body: d.body, author: { id: d.author, username: Object.keys(USERS).find((k) => USERS[k as keyof typeof USERS] === d.author) }, position: { new_path: d.path, new_line: d.line } }],
        }))];
      }
      if (mr[2] === "commits") {
        const lines = sh("log", "--reverse", "--format=%H %ae", `${found.target_branch}..${found.source_branch}`).split("\n").filter(Boolean);
        return [200, lines.map((l) => ({ id: l.split(" ")[0], author_email: l.split(" ")[1] }))];
      }
      if (state.refuseChecks) return [403, { message: "403 Forbidden" }];
      const sha = shaOf(found)!;
      const made = pipelines.get(sha);
      return [200, made ? [{ id: made.id, status: "failed", sha }] : []];
    }
    const jobs = /^\/pipelines\/(\d+)\/jobs$/.exec(rest);
    if (jobs) return [200, [...pipelines.values()].find((p) => p.id === Number(jobs[1]))?.jobs.map(({ id, name }) => ({ id, name })) ?? []];
    const trace = /^\/jobs\/(\d+)\/trace$/.exec(rest);
    if (trace) return [200, { __text: [...pipelines.values()].flatMap((p) => p.jobs).find((j) => j.id === Number(trace[1]))?.log ?? "" }];
    if (rest.startsWith("/merge_requests") && method === "GET" && !query.get("source_branch")) {
      return [200, merges.filter((m) => m.state === (query.get("state") === "merged" ? "merged" : m.state)).reverse().map(mergeJson)];
    }
    if (rest.startsWith("/merge_requests") && method === "GET") {
      return [200, merges.filter((m) => m.source_branch === query.get("source_branch")).reverse().map(mergeJson)];
    }
    if (rest === "/merge_requests") {
      const refusal = refusals.shift();
      if (refusal) return refusal;
      if (merges.some((m) => m.source_branch === body.source_branch)) return [409, { message: ["Another open merge request already exists"] }];
      const made: MergeRecord = {
        ...(space.path !== PROJECT && { path: space.path }), iid: 100 + merges.length, title: body.title, description: body.description, source_branch: body.source_branch, target_branch: body.target_branch,
        state: "opened", notes: [], discussions: [],
      };
      merges.push(made);
      return [201, mergeJson(made)];
    }
    return missing;
  }

  function gitHttp(request: IncomingMessage, response: ServerResponse, path: string, query: string) {
    const expected = `Basic ${Buffer.from(`oauth2:${TOKEN}`).toString("base64")}`;
    if (request.headers.authorization !== expected) return void response.writeHead(401, { "www-authenticate": "Basic" }).end();
    const child = spawn("git", ["http-backend"], {
      env: {
        ...process.env, GIT_PROJECT_ROOT: gitRoot, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "oauth2", PATH_INFO: path,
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

  /** The file of a multipart form with one part. */
  const filePart = (body: Buffer, contentType: string) => {
    const boundary = Buffer.from(`--${/boundary=(.+)$/.exec(contentType)?.[1] ?? ""}`);
    const start = body.indexOf(boundary);
    const head = body.indexOf("\r\n\r\n", start);
    const end = body.indexOf(Buffer.concat([Buffer.from("\r\n"), boundary]), head);
    const name = /filename="([^"]+)"/.exec(body.subarray(start, head).toString("latin1"))?.[1] ?? "file";
    return { name, bytes: body.subarray(head + 4, end) };
  };

  const server = createServer((request, response) => {
    const { pathname, searchParams, search } = new URL(request.url!, "http://stand-in");
    // The project's clone address is its path; the bare repository on disk is named for its last part.
    const cloned = [...spaces.keys()].find((path) => pathname.startsWith(`/${path}.git/`));
    if (cloned) return gitHttp(request, response, `/${cloned.split("/").at(-1)}${pathname.slice(`/${cloned}`.length)}`, search.slice(1));
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const into = [...spaces.values()].find((s) => pathname === `/api/v4/projects/${encodeURIComponent(s.path)}/uploads`);
      if (request.method === "POST" && into && request.headers["private-token"] === TOKEN) {
        const { uploads } = into;
        const file = filePart(Buffer.concat(chunks), String(request.headers["content-type"]));
        // An upload whose file name matches `state.refuseUpload` fails, as a server error would.
        if (state.refuseUpload?.test(file.name)) return void response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ message: "500 Internal Server Error" }));
        const path = `/uploads/${(uploads.size + 1).toString(16).padStart(32, "0")}/${file.name}`;
        uploads.set(path, file);
        return void response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ alt: file.name, url: path, full_path: `/${into.path}${path}`, markdown: `![${file.name}](${path})` }));
      }
      const [status, answer] = request.headers["private-token"] === TOKEN
        ? api(request.method!, pathname, searchParams, chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined)
        : [401, { message: "401 Unauthorized" }];
      if (answer && typeof answer === "object" && "__text" in answer) return void response.writeHead(200, { "content-type": "text/plain" }).end((answer as { __text: string }).__text);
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
    options: { repository: PROJECT, token: TOKEN, server: url },
    issues, issue, say, merges, refusals, labels, asked, state, uploads,
    /** The issues, labels, merge requests and uploads of one of the played projects. */
    project: (path: string) => spaces.get(path)!,
    /** A person puts a label on the issue, which the issue's resource label events then say. */
    addLabel: (i: StandInIssue, login: keyof typeof USERS, name: string, at = Date.now()) => {
      i.labels = [...new Set([...i.labels, name])];
      (i.labelEvents ??= []).push({ action: "add", label: { name }, user: { id: USERS[login] }, created_at: new Date(Math.floor(at / 1000) * 1000).toISOString() });
    },
    /** A person's thumbs-up on the note that holds this text, at `at`. */
    react: (i: StandInIssue, holds: string, login: keyof typeof USERS, content = "thumbsup", at = Date.now()) => {
      const found = i.notes.findLast((n) => n.body.includes(holds))!;
      (found.awards ??= []).push({ name: content, user: { id: USERS[login] }, created_at: new Date(Math.floor(at / 1000) * 1000).toISOString() });
      // The real server stamps the note's updated_at just after a reaction.
      const bumped = Math.max(Math.floor(at / 1000) * 1000, Date.parse(found.created_at!)) + 65;
      if (!found.updated_at || Date.parse(found.updated_at) < bumped) found.updated_at = new Date(bumped).toISOString();
    },
    /** The note that holds this text is changed afterwards. */
    edit: (i: StandInIssue, holds: string) => {
      const found = i.notes.findLast((n) => n.body.includes(holds))!;
      found.updated_at = new Date(Date.parse(found.created_at!) + 60_000).toISOString();
    },
    /** A person's comment on the merge request itself. */
    sayOnChange: (iid: number, login: keyof typeof USERS, body: string) => {
      const at = new Date().toISOString();
      merges.find((m) => m.iid === iid)!.notes.push({ body, system: false, author: { id: USERS[login] }, id: nextNote++, created_at: at, updated_at: at });
    },
    /** A review discussion. A reviewer who is a developer of the project is trusted; anyone else is not. */
    thread: (iid: number, thread: { login: "bob" | "mallory"; body: string; path?: string; line?: number; resolved?: boolean }) => {
      merges.find((m) => m.iid === iid)!.discussions.push({
        resolved: thread.resolved ?? false, path: thread.path ?? "src/slug.js", line: thread.line ?? 2, author: USERS[thread.login], body: thread.body,
      });
    },
    /** A pipeline of a commit whose jobs failed. */
    failChecks: (sha: string, failed: { name: string; log: string }[]) =>
      void pipelines.set(sha, { id: 900 + pipelines.size, jobs: failed.map((f, i) => ({ id: 7000 + pipelines.size * 10 + i, name: f.name, log: f.log })) }),
    finish: (iid: number, how: "merged" | "closed") => void (merges.find((m) => m.iid === iid)!.state = how),
    /** What is in the played repository. */
    git: sh,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
