// A run's image: the environment's own image, by digest or Dockerfile, with a
// shared layer that adds git and a pinned Claude Code.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { bothNames, tempFolder, type Environment, type ImageStore } from "@conveyor/kernel";
import { docker, tryDocker } from "./docker.ts";

/** On every image Conveyor builds: the only images a cleanup may remove. */
export const IMAGE_LABEL = "conveyor.owned=1";

export const CLAUDE_CODE_VERSION = "2.1.347";
/** The standalone Pi the image carries, with the release's own checksums, and the captain's extension that runs Claude models through Claude Code. */
export const PI_VERSION = "1.10.0";
const PI_SHA256 = { x64: "9d3ab63c88f9974b74526b206592f50b2ef6e5858a5016d174a0234b28a6bd82", arm64: "8a481b3a167f8442813e2263b1f6025a99480ac39b1d02f841b4627a8b2aaaba" };
/** markdlabrecque/pi-claude-subscription v1.7.0, installed as it is from the lockfile beside this file. */
export const PI_EXTENSION_COMMIT = "19859d5ebc9415c8b6431bb6feb5ff95888f336a";
export const PI_EXTENSION_DIR = "/opt/conveyor-pi/node_modules/pi-claude-subscription";
/**
 * Conveyor's own node, last on a Pi step's PATH: the extension starts its tool server with `node`, which many
 * environment images do not have. An image's own node still comes first, as it does for the project's commands.
 */
export const PI_NODE_DIR = "/opt/conveyor-pi/bin";
const extensionFile = (name: string) => readFileSync(new URL(`../pi/${name}`, import.meta.url), "utf8");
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
  const tag = `conveyor/base:${id.replace("sha256:", "").slice(0, 16)}`;
  await docker(["tag", id, tag]);
  return tag;
}

/** Builds with no context files, so a build reads nothing from this computer. */
async function build(dockerfile: string, repository: string): Promise<string> {
  const temp = tempFolder("build");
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
FROM ${NODE_IMAGE} AS pi
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git && rm -rf /var/lib/apt/lists/*
RUN case "$(uname -m)" in x86_64) arch=x64; sum=${PI_SHA256.x64};; aarch64) arch=arm64; sum=${PI_SHA256.arm64};; *) exit 1;; esac \\
 && node -e 'fetch(process.argv[1]).then((r) => r.arrayBuffer()).then((b) => require("fs").writeFileSync("/pi.tar.gz", Buffer.from(b)))' "https://github.com/earendil-works/pi/releases/download/v${PI_VERSION}/pi-linux-$arch.tar.gz" \\
 && echo "$sum  /pi.tar.gz" | sha256sum --check - && mkdir /opt/pi && tar -xzf /pi.tar.gz -C /opt/pi
WORKDIR /opt/conveyor-pi
COPY <<'EOF' package.json
${extensionFile("extension.package.json")}EOF
COPY <<'EOF' package-lock.json
${extensionFile("extension.package-lock.json")}EOF
# Locked, with no install scripts and none of the extension's peers: Pi supplies its own.
RUN npm ci --omit=dev --ignore-scripts --legacy-peer-deps
FROM ${base}
USER root
RUN command -v git >/dev/null || { apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*; }
RUN command -v rg >/dev/null && command -v fd >/dev/null || { apt-get update && apt-get install -y --no-install-recommends ripgrep fd-find && { command -v fd >/dev/null || ln -s "$(command -v fdfind)" /usr/local/bin/fd; } && rm -rf /var/lib/apt/lists/*; }
COPY --from=claude /claude /usr/local/bin/claude
COPY --from=pi /opt/pi/pi /opt/pi
COPY --from=pi /opt/conveyor-pi /opt/conveyor-pi
COPY --from=pi /usr/local/bin/node ${PI_NODE_DIR}/node
RUN ${PI_NODE_DIR}/node --version >/dev/null 2>&1 || { apt-get update && apt-get install -y --no-install-recommends libstdc++6 && rm -rf /var/lib/apt/lists/*; }
RUN ln -s /opt/pi/pi /usr/local/bin/pi && ${PI_NODE_DIR}/node --version && git --version && claude --version && pi --version && rg --version && fd --version && mkdir -p /workspace /home/conveyor && chown 1000:1000 /workspace /home/conveyor
# A service rolled back to a version from before the rename looks under the old name, in an image built after it.
RUN ln -s conveyor /home/foundry && ln -s conveyor-pi /opt/foundry-pi
`;

/** The id of the image a run of this environment uses, building it when needed. */
export async function runImage(environment: Environment): Promise<string> {
  let base: string;
  if (environment.dockerfile !== undefined) {
    if (environment.dockerfileText === undefined) throw new Error(`environment "${environment.id}": its Dockerfile was not loaded`);
    // The shared layer names its base by tag: a build cannot start from a bare id.
    base = `conveyor/dockerfile:${hash(environment.dockerfileText)}`;
    await docker(["buildx", "build", "--builder", "default", "--provenance=false", "--load", "--label", IMAGE_LABEL, "--tag", base, "-"], { input: environment.dockerfileText });
  } else if (environment.image) {
    base = await pin(environment.image);
  } else {
    throw new Error(`environment "${environment.id}" has no image or dockerfile`);
  }
  await ensureImage(NODE_IMAGE);
  return build(sharedLayer(base), "conveyor/env");
}

/** The images Conveyor built, as retention reads and removes them. An image a container uses is not removed. */
export const conveyorImages: ImageStore = {
  async list() {
    // Two --filter label arguments would ask for images that carry both marks, so each name is asked by itself.
    const ids: string[] = [];
    for (const label of bothNames(IMAGE_LABEL)) {
      ids.push(...(await docker(["image", "ls", "--all", "--quiet", "--no-trunc", "--filter", `label=${label}`])).split("\n").filter(Boolean));
    }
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
