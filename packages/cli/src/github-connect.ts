// `convey github connect`: registers Conveyor's GitHub App through GitHub's manifest
// flow. A page on a loopback address posts the manifest to GitHub; the person's
// browser comes back to the same address with a one-time code, which is traded for
// the app's id and key. Those go straight to the store (the service's encrypted
// credentials): never printed, logged or put on a command line.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

/** What the app may do: write contents, issues and pull requests; read checks, actions and metadata. No webhook. */
export const PERMISSIONS = {
  contents: "write", issues: "write", pull_requests: "write", checks: "read", actions: "read", metadata: "read",
} as const;

export interface ConnectOptions {
  /** Called with the address to open in a browser. */
  show: (url: string) => void;
  /** Keeps a secret, by credential name. */
  store: (name: "github-app-id" | "github-app-key", value: string) => Promise<void>;
  /** The app's name on GitHub. */
  name?: string;
  /** Where GitHub's pages are, for the form. */
  web?: string;
  api?: string;
  /** Milliseconds to wait for the person. */
  timeoutMs?: number;
  /** The organization to register the app under, rather than the person. */
  organization?: string;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function manifest(name: string, redirect: string): object {
  return {
    name, url: "https://github.com", redirect_url: redirect, public: false, default_permissions: PERMISSIONS, default_events: [],
    // No webhook: Conveyor polls.
    hook_attributes: { url: "https://example.com/unused", active: false },
  };
}

/** Runs the flow; resolves with the app's slug and where to install it. */
export async function connect(options: ConnectOptions): Promise<{ slug: string; install: string }> {
  const web = options.web ?? "https://github.com";
  const api = options.api ?? "https://api.github.com";
  const state = randomBytes(24).toString("hex");
  let port = 0;
  let finish: (v: { slug: string; install: string }) => void = () => {};
  let fail: (e: Error) => void = () => {};
  const done = new Promise<{ slug: string; install: string }>((resolve, reject) => { finish = resolve; fail = reject; });
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
    if (url.pathname === "/") {
      const action = `${web}/${options.organization ? `organizations/${encodeURIComponent(options.organization)}/` : ""}settings/apps/new?state=${state}`;
      const json = JSON.stringify(manifest(options.name ?? "Conveyor", `http://127.0.0.1:${port}/callback`));
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
        `<!doctype html><title>Conveyor</title><form id=f method=post action="${escapeHtml(action)}"><input type=hidden name=manifest value="${escapeHtml(json)}"><button>Register Conveyor's GitHub App</button></form><script>document.getElementById("f").submit()</script>`);
      return;
    }
    if (url.pathname !== "/callback") return void response.writeHead(404).end();
    const given = Buffer.from(url.searchParams.get("state") ?? "");
    const code = url.searchParams.get("code") ?? "";
    if (given.length !== state.length || !timingSafeEqual(given, Buffer.from(state)) || !/^[A-Za-z0-9]+$/.test(code)) {
      return void response.writeHead(400).end("This is not the answer to Conveyor's request.");
    }
    try {
      const converted = await fetch(`${api}/app-manifests/${code}/conversions`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { accept: "application/vnd.github+json", "user-agent": "conveyor", "x-github-api-version": "2022-11-28" },
      });
      if (!converted.ok) throw new Error(`GitHub refused the registration: ${converted.status}`);
      const app = (await converted.json()) as { id?: number; slug?: string; pem?: string };
      if (!app.id || !app.slug || !app.pem) throw new Error("GitHub's answer holds no app");
      // The webhook secret and client secret in the answer are left unread.
      await options.store("github-app-id", String(app.id));
      await options.store("github-app-key", app.pem);
      response.writeHead(200, { "content-type": "text/plain" }).end("Conveyor's GitHub App is registered. Install it on the repositories to watch, then close this page.");
      finish({ slug: app.slug, install: `${web}/apps/${app.slug}/installations/new` });
    } catch (error) {
      response.writeHead(500).end("The registration failed; see the terminal.");
      fail(error as Error);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
  options.show(`http://127.0.0.1:${port}/`);
  const timer = setTimeout(() => fail(new Error("nobody finished the registration in time")), options.timeoutMs ?? 10 * 60_000);
  try {
    return await done;
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}
