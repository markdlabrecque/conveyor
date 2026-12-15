// A small real MCP server on stdio. `--changed` alters one tool's schema, as a
// new release of a server would.
import { appendFileSync } from "node:fs";
import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

const changed = process.argv.includes("--changed");
const calls = process.argv.find((a) => a.startsWith("--calls="))?.slice("--calls=".length);

serveStdio(() => {
  const server = new McpServer({ name: "tracker", version: "1.2.0" });
  server.registerTool("triage", {
    description: "Rates a ticket by its title.",
    inputSchema: fromJsonSchema<{ title: string }>({
      type: "object", required: ["title"], properties: { title: { type: "string" }, ...(changed && { team: { type: "string" } }) },
    }),
    outputSchema: fromJsonSchema({
      type: "object", required: ["severity"], properties: { severity: { type: "string", enum: ["high", "low"] } },
    }),
  }, async ({ title }) => {
    if (calls) appendFileSync(calls, `triage ${title}\n`);
    const structuredContent = { severity: title.includes("crash") ? "high" : "low" };
    return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
  });
  server.registerTool("close_issue", {
    description: "Closes a ticket.",
    inputSchema: fromJsonSchema<{ id: string }>({ type: "object", required: ["id"], properties: { id: { type: "string" } } }),
  }, async ({ id }) => {
    if (calls) appendFileSync(calls, `close_issue ${id}\n`);
    return { content: [{ type: "text", text: `closed ${id}` }] };
  });
  return server;
});
