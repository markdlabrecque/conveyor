// Keeps the GitLab token alive. GitLab ends the old token the moment it rotates, so the order is fixed: prove the new
// one can be stored, rotate, store it and read it back, and only then use it. No message here holds a token.
import { rotateToken, tokenInfo } from "@conveyor/trackers";
import { daysLeft, TOKEN_RENEW_DAYS, type TokenHealth } from "@conveyor/kernel";
import type { CredentialStore } from "./service.ts";

const DAY = 86_400_000;
/** The lifetime asked of a renewed token; GitLab refuses more than its configured maximum, 365 days by default. */
const LIFETIME_DAYS = 360;

export interface RenewalParts {
  server: string;
  /** The token in use now. */
  current: () => string;
  /** Makes the running process use this token from now on. */
  adopt: (token: string) => void;
  store: CredentialStore;
  now?: () => number;
  pause?: (ms: number) => Promise<void>;
  rotate?: typeof rotateToken;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const why = (error: unknown) => (error as Error).message;

/**
 * Rotates the token and keeps the new one. Throws before rotating when the credential cannot be written, and
 * resolves with `written: false` when the new token is held only by this process.
 */
export async function renewToken(parts: RenewalParts): Promise<{ expiresAt: string | null; written: boolean; token: string; error?: string }> {
  const now = parts.now ?? Date.now;
  try {
    await parts.store.check();
  } catch (error) {
    throw new Error(`not renewed, and nothing was rotated: ${why(error)}`);
  }
  let made: { token: string; expiresAt: string | null };
  try {
    made = await (parts.rotate ?? rotateToken)(parts.server, parts.current(), day(now() + LIFETIME_DAYS * DAY));
  } catch (error) {
    throw new Error(`not renewed: GitLab did not rotate the token: ${why(error)}`);
  }
  // The old token is dead from here on: the new one is stored before anything else.
  let error: string | undefined;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await parts.store.write(made.token);
      error = undefined;
      break;
    } catch (failure) {
      error = why(failure);
      await (parts.pause ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(1000 * attempt);
    }
  }
  parts.adopt(made.token);
  return { expiresAt: made.expiresAt, written: error === undefined, token: made.token, ...(error && { error }) };
}

/** The service's renewal: reads the expiry, renews from ten days before it, and retries only what is safe. */
export class TokenWatch {
  #parts: RenewalParts;
  /** A rotated token the store could not take yet: held here, and written again before anything else. */
  #pending: string | null = null;
  health: TokenHealth | null = null;

  constructor(parts: RenewalParts) { this.#parts = parts; }

  async check(): Promise<TokenHealth> {
    const now = (this.#parts.now ?? Date.now)();
    const done = (health: Omit<TokenHealth, "checkedAt">) => (this.health = { checkedAt: now, ...health });
    const kept = this.health?.expiresAt ?? null;
    if (this.#pending) {
      try {
        await this.#parts.store.write(this.#pending);
        this.#pending = null;
        return done({ expiresAt: kept, renewal: "renewed; the new token is stored" });
      } catch (error) {
        return done({ expiresAt: kept, renewal: "renewed, but the new token is held in memory only", error: `cannot store it: ${why(error)}; trying again within the hour. Until it is stored, a restart loses the sign-in` });
      }
    }
    let expiresAt: string | null;
    try {
      expiresAt = (await tokenInfo(this.#parts.server, this.#parts.current())).expiresAt;
    } catch (error) {
      return done({ expiresAt: kept, error: `expiry not read: ${why(error)}` });
    }
    if (!expiresAt || daysLeft(expiresAt, now) > TOKEN_RENEW_DAYS) return done({ expiresAt });
    try {
      const renewed = await renewToken(this.#parts);
      if (!renewed.written) this.#pending = renewed.token;
      return done({ expiresAt: renewed.expiresAt, renewal: renewed.written ? "renewed" : "renewed, but the new token is held in memory only", ...(renewed.error && { error: `cannot store it: ${renewed.error}; trying again within the hour. Until it is stored, a restart loses the sign-in` }) });
    } catch (error) {
      // Nothing was rotated, so the same check is safe at the next tick.
      return done({ expiresAt, error: `${why(error)}; trying again within the hour` });
    }
  }
}
