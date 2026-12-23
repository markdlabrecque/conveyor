// The GitLab access token's own life: when it expires, and its self-rotation. Rotation ends the old token at once,
// so a caller keeps the new one before it does anything else. No message here holds a token.
export interface TokenInfo {
  /** `YYYY-MM-DD`, or null for a token that does not expire. */
  expiresAt: string | null;
  active: boolean;
}

async function ask<T>(server: string, token: string, method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${server.replace(/\/+$/, "")}/api/v4${path}`, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    headers: { accept: "application/json", "private-token": token.replace(/\s/g, ""), "user-agent": "conveyor", ...(body !== undefined && { "content-type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) {
    let why = "";
    try {
      const parsed = JSON.parse(text) as { message?: unknown; error?: string };
      why = typeof parsed.message === "string" ? parsed.message : (parsed.error ?? "");
    } catch { /* not JSON */ }
    throw new Error(`GitLab ${method} ${path}: ${response.status} ${why}`.trim());
  }
  return JSON.parse(text) as T;
}

/** The token's own expiry, read from the API with the token itself. */
export async function tokenInfo(server: string, token: string): Promise<TokenInfo> {
  const found = await ask<{ expires_at?: string | null; active?: boolean }>(server, token, "GET", "/personal_access_tokens/self");
  return { expiresAt: found.expires_at ?? null, active: found.active !== false };
}

/** Rotates the token with itself (it needs the api scope). The old token ends at once; the answer holds the new one. */
export async function rotateToken(server: string, token: string, expiresAt?: string): Promise<{ token: string; expiresAt: string | null }> {
  const made = await ask<{ token?: string; expires_at?: string | null }>(server, token, "POST", "/personal_access_tokens/self/rotate", expiresAt ? { expires_at: expiresAt } : undefined);
  if (!made.token) throw new Error("GitLab rotated the token but its answer held no new token");
  return { token: made.token, expiresAt: made.expires_at ?? null };
}
