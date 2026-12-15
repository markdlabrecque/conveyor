// A run's image: the environment's own image, by digest or Dockerfile, with a
// shared layer that adds git and a pinned Claude Code.
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Environment, ImageStore } from "@foundry/kernel";
import { docker, tryDocker } from "./docker.ts";

/** On every image Foundry builds: the only images a cleanup may remove. */
export const IMAGE_LABEL = "foundry.owned=1";

export const CLAUDE_CODE_VERSION = "2.1.347";
/** Runs the egress proxy, and fetches Claude Code for the shared layer. */
export const NODE_IMAGE = "node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8";

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export async function ensureImage(reference: string): Promise<void> {
  if ((await tryDocker(["image", "inspect", reference])).code !== 0) await docker(["pull", "--quiet", reference]);
}

/** The reference by digest. */
async function pin(reference: string): Promise<string> {
  await ensureImage(reference);
  if (reference.includes("@sha256:")) return reference;
  const found = JSON.parse(await docker(["image", "inspect", "--format", "{{json .RepoDigests}}", reference])) as string[];
  if (found[0]) return found[0];
  // An image that was built here has no registry digest: name it by its id.
  const id = (await docker(["image", "inspect", "--format", "{{.Id}}", reference])).trim();
  const tag = `foundry/base:${id.replace("sha256:", "").slice(0, 16)}`;
  await docker(["tag", id, tag]);
  return tag;
}

/** Builds with no context files, so a build reads nothing from this computer. */
async function build(dockerfile: string, repository: string): Promise<string> {
  const temp = await mkdtemp(join(tmpdir(), "foundry-build-"));
  try {
    const idFile = join(temp, "id");
    await docker(["buildx", "build", "--builder", "default", "--provenance=false", "--load", "--label", IMAGE_LABEL, "--iidfile", idFile, "-"], { input: dockerfile });
    const id = (await readFile(idFile, "utf8")).trim();
    // A tag keeps a prune from removing an image that a waiting run still needs.
    await docker(["tag", id, `${repository}:${id.replace("sha256:", "").slice(0, 16)}`]);
    return id;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const sharedLayer = (base: string) => `FROM ${NODE_IMAGE} AS claude
RUN npm install --global @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \\
 && cp "$(find /usr/local/lib/node_modules -type f -name claude -path '*claude-code-linux-*' | head -n 1)" /claude
FROM ${base}
USER root
RUN command -v git >/dev/null || { apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*; }
COPY --from=claude /claude /usr/local/bin/claude
RUN git --version && claude --version && mkdir -p /workspace /home/foundry && chown 1000:1000 /workspace /home/foundry
`;

/** The id of the image a run of this environment uses, building it when needed. */
export async function runImage(environment: Environment): Promise<string> {
  let base: string;
  if (environment.dockerfile !== undefined) {
    if (environment.dockerfileText === undefined) throw new Error(`environment "${environment.id}": its Dockerfile was not loaded`);
    // The shared layer names its base by tag: a build cannot start from a bare id.
    base = `foundry/dockerfile:${hash(environment.dockerfileText)}`;
    await docker(["buildx", "build", "--builder", "default", "--provenance=false", "--load", "--label", IMAGE_LABEL, "--tag", base, "-"], { input: environment.dockerfileText });
  } else if (environment.image) {
    base = await pin(environment.image);
  } else {
    throw new Error(`environment "${environment.id}" has no image or dockerfile`);
  }
  await ensureImage(NODE_IMAGE);
  return build(sharedLayer(base), "foundry/env");
}

/** The images Foundry built, as retention reads and removes them. An image a container uses is not removed. */
export const foundryImages: ImageStore = {
  async list() {
    const ids = (await docker(["image", "ls", "--all", "--quiet", "--no-trunc", "--filter", `label=${IMAGE_LABEL}`])).split("\n").filter(Boolean);
    if (!ids.length) return [];
    const text = await docker(["image", "inspect", "--format", "{{json .}}", ...new Set(ids)]);
    return text.split("\n").filter(Boolean).map((line) => {
      const image = JSON.parse(line) as { Id: string; Created: string; RepoTags: string[] | null };
      return { id: image.Id, createdAt: Date.parse(image.Created), tags: image.RepoTags ?? [] };
    });
  },
  async remove(image) {
    // Without --force: Docker refuses an image that a container, or another image, still uses.
    for (const name of image.tags.length ? image.tags : [image.id]) {
      const result = await tryDocker(["image", "rm", name]);
      if (result.code !== 0 && !/no such image|conflict|in use|being used/i.test(result.stderr)) throw new Error(`could not remove ${name}: ${result.stderr.trim()}`);
    }
  },
};
