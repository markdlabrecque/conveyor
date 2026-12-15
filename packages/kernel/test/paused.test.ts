// Intent: FOUN-39 piece 5 - a project marked paused, such as one whose repository the token was not given, is no error in status.
import assert from "node:assert/strict";
import { test } from "node:test";
import { healthLine } from "../src/health.ts";

test("a paused project is said to be paused, with no failure or error", () => {
  const line = healthLine({ queued: 0, running: 0, waiting: 0 }, {
    pid: 1, writtenAt: 0, diskBytes: null,
    polls: [{ project: "pilot", paused: true, lastPollAt: null, lastOkAt: null, lastError: null, failures: 0, nextPollAt: null }],
  }, Date.now());
  assert.equal(line, "0 queued, 0 running, 0 waiting; pilot: paused");
});
