// Who is asking, for the one request that changes anything. Tailscale Serve adds
// the Tailscale-User-Login header to what it proxies, and removes one a client
// sent. The header alone proves nothing here: any program on this computer can
// connect to the loopback port and write it. So it is read only from a connection
// that Tailscale's daemon opened, told by the user that owns the other end.
import { readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { pageOrigin } from "@conveyor/kernel";

/** 127.0.0.1 and a port, as /proc/net/tcp writes them. */
const loopback = (port: number) => `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`;

/** The user that owns the far end of a loopback connection, or null where the system cannot say. */
async function peerUid(socket: Socket): Promise<number | null> {
  const [near, far] = [socket.localPort, socket.remotePort];
  if (!near || !far) return null;
  const table = await readFile("/proc/net/tcp", "utf8").catch(() => "");
  const row = table.split("\n").map((line) => line.trim().split(/\s+/))
    // Established, from their port to ours.
    .find((f) => f[1] === loopback(far) && f[2] === loopback(near) && f[3] === "01");
  return row ? Number(row[7]) : null;
}

/**
 * The Tailscale login of the person whose request Tailscale Serve passed on, or null. It takes the configured https
 * name, exactly one login header, and a connection from `proxyUid`, the user Tailscale's daemon runs as.
 */
export async function tailscaleLogin(request: IncomingMessage, allowHost: string | null | undefined, proxyUid: number): Promise<string | null> {
  if (!pageOrigin(request.headers.host, allowHost)?.startsWith("https:")) return null;
  const [login, ...more] = request.headersDistinct["tailscale-user-login"] ?? [];
  if (!login || more.length) return null;
  return await peerUid(request.socket) === proxyUid ? login : null;
}
