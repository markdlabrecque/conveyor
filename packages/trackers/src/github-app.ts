// A GitHub App as Conveyor's sign-in: a JWT signed with the app's key asks for an
// installation token per repository, which lives an hour and is renewed before it
// ends. The key never leaves this process; a token goes to GitHub alone.
import { createPrivateKey, createSign } from "node:crypto";

/** A token is renewed once it has less than this left. */
export const RENEW_BEFORE_MS = 5 * 60_000;

export interface AppOptions {
  appId: string;
  /** The app's private key, as PEM. */
  privateKey: string;
  api?: string;
  now?: () => number;
  /** Milliseconds before a token's end at which it is renewed. */
  renewBeforeMs?: number;
}

export class AppError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const base64url = (data: Buffer | string) => Buffer.from(data).toString("base64url");

export class GitHubApp {
  #id: string;
  #key;
  #api: string;
  #now: () => number;
  #renew: number;
  #tokens = new Map<string, { token: string; expiresAt: number; workflows: boolean }>();
  #identity: { slug: string; botId: string } | null = null;

  constructor(options: AppOptions) {
    this.#id = options.appId.trim();
    if (!/^\d+$/.test(this.#id)) throw new Error("the GitHub App id is not a number");
    this.#key = createPrivateKey(options.privateKey);
    this.#api = options.api ?? "https://api.github.com";
    this.#now = options.now ?? Date.now;
    this.#renew = options.renewBeforeMs ?? RENEW_BEFORE_MS;
  }

  /** Signed for ten minutes at most, backdated a minute for clocks that differ. */
  jwt(): string {
    const now = Math.floor(this.#now() / 1000);
    const head = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = base64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: this.#id }));
    const signature = createSign("RSA-SHA256").update(`${head}.${claims}`).sign(this.#key);
    return `${head}.${claims}.${base64url(signature)}`;
  }

  async #call<T>(method: string, path: string, bearer: string | null, body?: unknown): Promise<T> {
    const response = await fetch(`${this.#api}${path}`, {
      method, redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: {
        accept: "application/vnd.github+json", ...(bearer !== null && { authorization: `Bearer ${bearer}` }), "user-agent": "conveyor", "x-github-api-version": "2022-11-28",
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) {
      let message = "";
      try { message = (JSON.parse(text) as { message?: string }).message ?? ""; } catch { /* not JSON */ }
      throw new AppError(`GitHub ${method} ${path}: ${response.status} ${message}`.trim(), response.status);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  /**
   * A token for one repository, from the cache while it has time left. Null when the app is not installed on
   * the repository, which is how a repository outside the installation shows.
   */
  async token(repository: string): Promise<string | null> {
    const cached = this.#tokens.get(repository);
    if (cached && cached.expiresAt - this.#now() > this.#renew) return cached.token;
    this.#tokens.delete(repository);
    const installation = await this.#installation(repository);
    if (!installation) return null;
    const name = repository.split("/")[1]!;
    const made = await this.#call<{ token: string; expires_at: string; permissions?: { workflows?: string } }>(
      "POST", `/app/installations/${installation.id}/access_tokens`, this.jwt(), { repositories: [name] });
    this.#tokens.set(repository, { token: made.token, expiresAt: Date.parse(made.expires_at), workflows: made.permissions?.workflows === "write" });
    return made.token;
  }

  /** The app's installation on a repository; null when it has none. */
  async #installation(repository: string): Promise<{ id: number; permissions?: { workflows?: string } } | null> {
    try {
      return await this.#call("GET", `/repos/${repository}/installation`, this.jwt());
    } catch (error) {
      if ((error as AppError).status === 404) return null;
      throw error;
    }
  }

  /**
   * Whether the app may push a change of a file under .github/workflows to this repository, asked of GitHub each time:
   * a person can widen an installation by hand. A token made before that does not have it, so it is made again.
   */
  async mayChangeWorkflows(repository: string): Promise<boolean> {
    if ((await this.#installation(repository))?.permissions?.workflows !== "write") return false;
    if (this.#tokens.get(repository)?.workflows === false) this.#tokens.delete(repository);
    return true;
  }

  /** Forgets a repository's token, as when GitHub refused it before its time. */
  forget(repository: string): void {
    this.#tokens.delete(repository);
  }

  /** The app's slug and the id of its bot user, which GitHub gives what the app writes. */
  async identity(): Promise<{ slug: string; botId: string }> {
    if (this.#identity) return this.#identity;
    const app = await this.#call<{ slug: string }>("GET", "/app", this.jwt());
    const bot = await this.#call<{ id: number }>("GET", `/users/${encodeURIComponent(`${app.slug}[bot]`)}`, null);
    return (this.#identity = { slug: app.slug, botId: String(bot.id) });
  }
}
