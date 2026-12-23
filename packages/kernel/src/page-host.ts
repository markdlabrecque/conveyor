// Which names the web page and its Ask addresses answer to. A request made to any
// other name is refused, so that another site's name that resolves to 127.0.0.1
// cannot read the journal. One more name can be configured, for a proxy on this
// computer that ends TLS, such as Tailscale Serve.

const LOOPBACK = ["127.0.0.1", "localhost"];
const NAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** The configured extra name: undefined when nothing was said, null when none is wanted. */
export function parseAllowHost(text: string | undefined): string | null | undefined {
  if (text === undefined) return undefined;
  const name = text.trim().toLowerCase();
  if (name === "none" || name === "") return null;
  if (!NAME.test(name)) throw new Error(`--allow-host must be one full host name, without a scheme, port or path (such as machine.example.ts.net), or none: ${JSON.stringify(text)}`);
  return name;
}

/** The origin of the page when it is opened with this Host header, or null when Conveyor does not answer to that name. */
export function pageOrigin(hostHeader: string | undefined, allowHost?: string | null): string | null {
  const name = (hostHeader ?? "").replace(/:\d+$/, "");
  if (LOOPBACK.includes(name)) return `http://${hostHeader}`;
  // The extra name is reached only through a proxy that ends TLS.
  return allowHost && name === allowHost ? `https://${hostHeader}` : null;
}
