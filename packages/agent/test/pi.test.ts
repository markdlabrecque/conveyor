// Intent: FOUN-228's pi-backend part. A Claude setup token goes through Pi only with the captain's extension; any 400
// stops the run; errors are classed from the response status and headers; stdout is split on LF only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { answerClass, Lines, providerProblem, PI_PROVIDERS } from "../src/pi.ts";

const token = { ANTHROPIC_BASE_URL: "http://conveyor-proxy:3128", CLAUDE_CODE_OAUTH_TOKEN: "conveyor-route-x" };
const key = { ANTHROPIC_BASE_URL: "http://conveyor-proxy:3128", ANTHROPIC_API_KEY: "conveyor-route-x" };

test("a setup token is allowed through the captain's extension and refused for Pi's anthropic provider and any other", () => {
  assert.equal(providerProblem("pi-claude-subscription", token), null);
  assert.match(providerProblem("anthropic", token)!, /only with the pi-claude-subscription extension/);
  assert.match(providerProblem("some-other-extension", token)!, /not allowed/);
  assert.deepEqual([...PI_PROVIDERS], ["pi-claude-subscription", "anthropic"]);
});

test("an API key goes through Pi's own provider, and the extension cannot use one", () => {
  assert.equal(providerProblem("anthropic", key), null);
  assert.match(providerProblem("pi-claude-subscription", key)!, /cannot use an API key/);
});

test("any 400 stops the run; 429, 529 and 5xx are read from status and headers, never from text", () => {
  assert.deepEqual(answerClass(400, {}, 0, 0), { errorClass: "refused", stop: true });
  assert.equal(answerClass(200, {}, 0, 0), null);
  assert.deepEqual(answerClass(429, {}, 0, 0), { errorClass: "passing" });
  assert.deepEqual(answerClass(429, { "anthropic-ratelimit-unified-status": "allowed_warning" }, 0, 0), { errorClass: "passing" });
  assert.deepEqual(answerClass(429, { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": "1800000000" }, 5, 60_000), { errorClass: "limit", resumeAt: 1_800_000_000_000 + 60_000 });
  assert.deepEqual(answerClass(429, { "anthropic-ratelimit-unified-status": "rejected" }, 5, 0), { errorClass: "limit", resumeAt: 5 + 3_600_000 });
  for (const status of [500, 502, 529]) assert.deepEqual(answerClass(status, {}, 0, 0), { errorClass: "passing" });
  assert.deepEqual(answerClass(401, {}, 0, 0), { errorClass: "engine" });
});

test("stdout is split on LF only: a carriage return or U+2028 inside a line does not end it", () => {
  const lines = new Lines();
  assert.deepEqual(lines.push('{"a":"x\u2028y\r'), []);
  assert.deepEqual(lines.push('z"}\n{"b":1}\n{"c"'), ['{"a":"x\u2028y\rz"}', '{"b":1}']);
  assert.deepEqual(lines.push(":2}\n"), ['{"c":2}']);
});
