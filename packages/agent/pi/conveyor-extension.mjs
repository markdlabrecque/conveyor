// Conveyor's own Pi extension, loaded beside the captain's pi-claude-subscription and nothing else.
// It gives the agent its typed result and the MCP tools the host holds, and tells the host what Anthropic answered.
//
//  - StructuredOutput takes the step's schema and ends the turn when it is called with a valid result.
//  - Each MCP tool is relayed to the host over Pi's RPC channel: the host holds the server, the container never does.
//  - Every answer of the model's service is reported on stderr, as its status and the rate-limit headers: the host
//    reads error classes from them and never from the text of an error.
import { readFileSync } from "node:fs";

export default function (pi) {
  const config = JSON.parse(readFileSync(process.env.CONVEYOR_PI_CONFIG, "utf8"));
  pi.registerTool({
    name: "StructuredOutput",
    label: "Result",
    description: "Return the final result of this task. Call it once, when the work is done, with a value that matches the schema.",
    parameters: config.schema,
    async execute(_id, params) {
      return { content: [{ type: "text", text: "Result recorded." }], details: params, terminate: true };
    },
  });
  for (const tool of config.tools) {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description ?? tool.name,
      parameters: tool.inputSchema,
      async execute(_id, params, _signal, _update, ctx) {
        const answer = await ctx.ui.input("conveyor-mcp", JSON.stringify({ server: tool.server, tool: tool.tool, args: params }));
        const reply = JSON.parse(answer ?? "null");
        if (!reply || reply.error !== undefined) throw new Error(reply?.error ?? "the host did not answer");
        return { content: reply.content, details: {} };
      },
    });
  }
  pi.on("after_provider_response", (event) => {
    const headers = {};
    for (const [name, value] of Object.entries(event.headers ?? {})) {
      if (/^(anthropic-ratelimit-|retry-after$|request-id$)/i.test(name)) headers[name.toLowerCase()] = String(value);
    }
    console.error(`CONVEYOR_RESPONSE ${JSON.stringify({ status: event.status, headers })}`);
  });
}
