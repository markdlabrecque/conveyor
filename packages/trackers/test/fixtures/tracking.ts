// Made-up projects for the title and tracking tests: no real repository's definition is read.
import type { Project, TrackingSettings } from "@conveyor/kernel";

/** A minimal project with the given tracking settings. */
export const titled = (id: string, tracking?: TrackingSettings): Project => ({
  type: "project", id, repo: `../${id}`, environment: "node-24", gates: [], workflow: "ticket-to-merge-request", tracking,
});

/** A project that titles its changes by type, from the ticket's label. */
export const TYPED: TrackingSettings = {
  title: { pattern: "{type}: {subject}", types: { bug: "fix", enhancement: "feat", documentation: "docs" }, fallback: "feat" },
  closeOnMerge: true,
};

/** A project that titles by type and ticket number, and labels the ticket's stage. */
export const NUMBERED: TrackingSettings = {
  title: { pattern: "{type}: #{number} {subject}", types: { bug: "fix", feature: "feat", docs: "docs", chore: "chore" }, fallback: "chore" },
  labels: { start: { add: ["stage::building"] } },
  closeOnMerge: false,
};

/** A project with no title rule. */
export const PLAIN: TrackingSettings = { closeOnMerge: true };
