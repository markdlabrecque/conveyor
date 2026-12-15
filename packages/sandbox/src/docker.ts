// The Docker CLI. Every argument is passed as its own word, never through a shell.
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";

export interface DockerResult { code: number; stdout: string; stderr: string }

export interface DockerOptions {
  input?: string | Buffer;
  signal?: AbortSignal;
  /** Added to this process's environment, for values that must not be on a command line. */
  env?: NodeJS.ProcessEnv;
  /** Sends stdout to a file, so that binary data is not decoded. */
  stdoutFile?: string;
}

const MAX = 4_000_000;
const MAX_FILE = 1024 * 1024 * 1024;

export function tryDocker(args: string[], options: DockerOptions = {}): Promise<DockerResult> {
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { env: { ...process.env, ...options.env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const keep = (text: string, chunk: Buffer) => {
      const all = text + chunk.toString("utf8");
      return all.length > MAX ? all.slice(-MAX / 2) : all;
    };
    const file = options.stdoutFile ? createWriteStream(options.stdoutFile) : null;
    let written = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      if (!file) return void (stdout = keep(stdout, chunk));
      if ((written += chunk.length) > MAX_FILE) child.kill("SIGKILL");
      else file.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => (stderr = keep(stderr, chunk)));
    const kill = () => child.kill("SIGKILL");
    options.signal?.addEventListener("abort", kill, { once: true });
    child.on("error", reject);
    child.on("close", (code) => {
      options.signal?.removeEventListener("abort", kill);
      const done = () => (options.signal?.aborted ? reject(options.signal.reason) : resolve({ code: code ?? 128, stdout, stderr }));
      if (file) file.end(done);
      else done();
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
  });
}

export async function docker(args: string[], options: DockerOptions = {}): Promise<string> {
  const result = await tryDocker(args, options);
  if (result.code !== 0) {
    const verb = args.slice(0, 2).join(" ");
    throw new Error(`docker ${verb} failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(-2000)}`);
  }
  return result.stdout;
}

export const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);
