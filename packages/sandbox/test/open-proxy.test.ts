// Intent: CNV-134. The egress proxy lets any public host through on ports 80 and 443 only while it is opened, keeps
// refusing inward and private addresses while open, and refuses everything again once closed. It runs here as a plain
// process; the CONNECT to a public address may fail offline, so only the proxy's own decision is checked.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const PROXY = fileURLToPath(new URL("../src/proxy.mjs", import.meta.url));

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  return port;
}

type Entry = { kind: string; host?: string; port?: number; allowed?: boolean; open?: boolean };

async function startProxy() {
  const [port, controlPort] = [await freePort(), await freePort()];
  const child = spawn(process.execPath, [PROXY], {
    env: { PATH: process.env.PATH, CONVEYOR_PROXY_PORT: String(port), CONVEYOR_CONTROL_PORT: String(controlPort) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const log: Entry[] = [];
  let rest = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    for (const line of lines) if (line) log.push(JSON.parse(line));
  });
  const control = async (change: object) => {
    for (let n = 0; ; n++) {
      try {
        return await (await fetch(`http://127.0.0.1:${controlPort}/`, { method: "POST", body: JSON.stringify(change) })).text();
      } catch (error) {
        if (n > 100) throw error;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  };
  await control({});
  /** Waits for the proxy's decision on a request as well as its answer, which may come first. */
  const logged = async (ask: () => Promise<number>) => {
    const before = log.length;
    const status = await ask();
    for (let n = 0; log.length === before; n++) {
      if (n > 100) throw new Error("the proxy logged no decision");
      await new Promise((r) => setTimeout(r, 20));
    }
    return status;
  };
  /** The status the proxy answers a CONNECT with; 0 when the tunnel is opened and then fails. */
  const tunnel = (target: string) => logged(() => new Promise<number>((resolve) => {
    const asked = request({ host: "127.0.0.1", port, method: "CONNECT", path: target });
    asked.on("connect", (answer, socket) => {
      socket.destroy();
      resolve(answer.statusCode!);
    });
    asked.on("error", () => resolve(0));
    asked.setTimeout(5000, () => asked.destroy());
    asked.end();
  }));
  const get = (url: string) => logged(() => new Promise<number>((resolve) => {
    const asked = request({ host: "127.0.0.1", port, method: "GET", path: url, headers: { host: new URL(url).host } }, (answer) => {
      answer.resume();
      resolve(answer.statusCode!);
    });
    asked.on("error", () => resolve(0));
    asked.end();
  }));
  return { log, control, tunnel, get, stop: () => child.kill() };
}

test("the proxy opens to any public host on 80 and 443 only while opened, and never inwards", async (t) => {
  const proxy = await startProxy();
  t.after(proxy.stop);
  const decided = (host: string, port: number) => proxy.log.filter((e) => e.kind === "connect" && e.host === host && e.port === port).at(-1);

  assert.equal(await proxy.tunnel("1.1.1.1:443"), 403);
  assert.deepEqual({ ...decided("1.1.1.1", 443), at: undefined }, { at: undefined, kind: "connect", host: "1.1.1.1", port: 443, allowed: false });

  assert.equal(await proxy.control({ open: true }), "ok");
  await proxy.tunnel("1.1.1.1:443");
  assert.equal(decided("1.1.1.1", 443)!.allowed, true);
  assert.equal(decided("1.1.1.1", 443)!.open, true);

  for (const target of ["127.0.0.1:443", "10.0.0.1:443", "169.254.169.254:80", "[::ffff:10.0.0.1]:443", "localhost:443", "192.0.0.8:443", "1.1.1.1:22"]) {
    assert.equal(await proxy.tunnel(target), 403, target);
  }
  assert.equal(await proxy.get("http://192.168.1.1/"), 403);
  assert.equal(proxy.log.filter((e) => e.allowed && e.host !== "1.1.1.1").length, 0);
  assert.ok(proxy.log.filter((e) => !e.allowed).every((e) => e.open === undefined));

  assert.equal(await proxy.control({ open: false }), "ok");
  assert.equal(await proxy.tunnel("1.1.1.1:443"), 403);
  assert.equal(decided("1.1.1.1", 443)!.allowed, false);
});

test("a named host stays allowed after an opening closes, and only it", async (t) => {
  const proxy = await startProxy();
  t.after(proxy.stop);
  await proxy.control({ hosts: ["1.1.1.1"] });
  await proxy.control({ open: true });
  await proxy.control({ open: false });
  await proxy.tunnel("1.1.1.1:443");
  assert.equal(proxy.log.at(-1)!.allowed, true);
  assert.equal(proxy.log.at(-1)!.open, undefined);
  assert.equal(await proxy.tunnel("1.0.0.1:443"), 403);
});
