// Intent: a bug. A token with a line break in it crashed the run's proxy at the
// first model request, and the step failed without saying why.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DockerExecutor } from "@conveyor/sandbox";

const executor = (value: string) => new DockerExecutor({ model: { upstream: "https://api.anthropic.com", header: "authorization", value } });

test("a credential no header can carry is refused before any run, without quoting it", () => {
  assert.throws(() => executor("token-with-’quote"), (error: Error) => /cannot be sent in a header/.test(error.message) && !error.message.includes("token-with"));
});
