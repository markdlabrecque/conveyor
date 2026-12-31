// Intent: CNV-125 - a step's PATH and HOME go to its container as values, while the host's `docker` is found through, and
// reads its settings from, the host's own PATH and HOME. Other variables, a token among them, stay named only.
// Docker is played by a script on the host's PATH that answers what box() asks and records what `docker exec` gets.
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { once } from "node:events";
import { test } from "node:test";
import { DockerExecutor } from "@conveyor/sandbox";
import { scratch } from "../../kernel/test/scratch.ts";

test("a step's PATH and HOME reach the container as values and leave the host's docker its own", async (t) => {
  const dir = scratch("docker");
  const log = join(dir, "exec");
  writeFileSync(join(dir, "docker"), `#!/bin/sh
case "$1" in
  exec) [ "$2" = "--interactive" ] && { printf '%s\\n' "$*" "PATH=$PATH" "HOME=$HOME" "TOKEN=$TOKEN" > '${log}'; } ;;
  buildx) while [ $# -gt 0 ]; do [ "$1" = "--iidfile" ] && echo sha256:0123456789abcdef0123 > "$2"; shift; done ;;
esac
exit 0
`);
  chmodSync(join(dir, "docker"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${path}`;
  t.after(() => void (process.env.PATH = path));

  const box = await new DockerExecutor().box("exec-env");
  const child = box.spawn(["true"], { PATH: "/opt/in-container/bin", HOME: "/home/conveyor", TOKEN: "secret-token" });
  child.stdin.end();
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  const [command, hostPath, hostHome, token] = readFileSync(log, "utf8").trim().split("\n");
  assert.match(command!, /--env PATH=\/opt\/in-container\/bin --env HOME=\/home\/conveyor --env TOKEN conveyor-exec-env /);
  assert.doesNotMatch(command!, /secret-token/);
  assert.equal(hostPath, `PATH=${process.env.PATH}`);
  assert.equal(hostHome, `HOME=${process.env.HOME ?? ""}`);
  assert.equal(token, "TOKEN=secret-token");
});
