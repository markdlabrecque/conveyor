// The agent backend the engine is given: each agent definition runs on Claude Code unless it says `backend: pi`.
import type { AgentBackend } from "@conveyor/kernel";
import { ClaudeCode, type ClaudeCodeOptions } from "./claude.ts";
import { PiAgent, type PiOptions } from "./pi.ts";

export class Agents implements AgentBackend {
  readonly #claude: AgentBackend;
  readonly #pi: AgentBackend;

  constructor(options: ClaudeCodeOptions & { pi?: PiOptions } = {}) {
    const { pi, ...claude } = options;
    this.#claude = new ClaudeCode(claude);
    this.#pi = new PiAgent({ ...(claude.mcp && { mcp: claude.mcp }), ...(claude.warn && { warn: claude.warn }), ...(claude.resumeMarginMs !== undefined && { resumeMarginMs: claude.resumeMarginMs }), ...pi });
  }

  run(request: Parameters<AgentBackend["run"]>[0]) {
    return (request.agent.backend === "pi" ? this.#pi : this.#claude).run(request);
  }
}
