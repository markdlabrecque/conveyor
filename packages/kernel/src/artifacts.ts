import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "./canonical.ts";

/** Logs, transcripts and run inputs: files under runs/<run id>/, named by their sha256. */
export class Artifacts {
  dir: string;
  constructor(dir: string) { this.dir = dir; }

  path(runId: string, name: string): string {
    return join(this.dir, "runs", runId, "artifacts", name);
  }

  async write(runId: string, content: string): Promise<string> {
    const name = sha256(content);
    await mkdir(join(this.dir, "runs", runId, "artifacts"), { recursive: true });
    await writeFile(this.path(runId, name), content);
    return name;
  }

  /** Pictures and other bytes, named by their sha256 like text. */
  async writeBytes(runId: string, content: Buffer): Promise<string> {
    const name = createHash("sha256").update(content).digest("hex");
    await mkdir(join(this.dir, "runs", runId, "artifacts"), { recursive: true });
    await writeFile(this.path(runId, name), content);
    return name;
  }

  readBytes(runId: string, name: string): Promise<Buffer> {
    return readFile(this.path(runId, name));
  }

  read(runId: string, name: string): Promise<string> {
    return readFile(this.path(runId, name), "utf8");
  }
}
