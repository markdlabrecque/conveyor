// Hidden check, written from the delivered change of the registry's "Stronger data scent for missing GitLab information"
// ticket. A workspace page with no GitLab project says so, says nothing is broken, lists what is hidden and links to where
// the repository is added; one that has a project but no snapshot yet says it is waiting, not that it is missing; one
// with its snapshot shows no notice. The client page marks a workspace with no GitLab project. The workspaces are the
// repository's own seed fixtures: globex-microsite has no repository, umbrella-site has one and a snapshot.
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WorkspaceGitlabNotice } from "@/components/WorkspaceGitlabNotice";
import { WorkspacesSection } from "@/components/WorkspacesSection";
import { buildWorkspaceOverview } from "@/lib/workspace-overview";

const read = (path: string) => JSON.parse(readFileSync(`fixtures/data-seed/data/clients/${path}`, "utf8")).data;
const input = { clientDrive: null, slackChannels: [], repoActivity: null, now: new Date("2026-12-17T00:00:00Z") };
const microsite = read("globex/workspaces/globex-microsite.json");
const umbrella = read("umbrella/workspaces/umbrella-site.json");
const snapshot = read("umbrella/overview/umbrella-site.json");
const EDIT = "/clients/globex/workspaces/globex-microsite/edit";
const notice = (status: "missing" | "pending" | "ready") =>
  renderToStaticMarkup(createElement(WorkspaceGitlabNotice, { status, editUrl: EDIT, nonGitlabRepoProvider: null }));

describe("which state a workspace is in", () => {
  it("is missing without a GitLab project, pending with one and no snapshot, ready with both", () => {
    expect(buildWorkspaceOverview({ ...input, workspace: microsite, digest: null }).gitlabStatus).toBe("missing");
    expect(buildWorkspaceOverview({ ...input, workspace: umbrella, digest: null }).gitlabStatus).toBe("pending");
    expect(buildWorkspaceOverview({ ...input, workspace: umbrella, digest: snapshot }).gitlabStatus).toBe("ready");
  });
});

describe("the notice on the workspace page", () => {
  it("missing: says nothing is broken, what is hidden and where to add the repository", () => {
    const html = notice("missing");
    expect(html).toContain("No GitLab project");
    expect(html).toContain("Nothing is broken");
    for (const section of ["Tickets", "Recent activity", "Blockers", "Action items"]) expect(html).toContain(section);
    expect(html).toContain(`href="${EDIT}#repository"`);
  });

  it("pending: says it is waiting for a snapshot, never that the project is missing", () => {
    const html = notice("pending");
    expect(html).toContain("snapshot");
    expect(html).not.toContain("No GitLab project");
  });

  it("ready: shows nothing", () => {
    expect(notice("ready")).toBe("");
  });
});

describe("the client page", () => {
  const section = (has_gitlab_project: boolean) => renderToStaticMarkup(createElement(WorkspacesSection, {
    client: {
      client_id: "globex", hasHarvest: false,
      workspaces: [{ id: "globex-microsite", workspace_id: "globex-microsite", workspace_name: "Globex Microsite", status: "active", environments: [], has_gitlab_project }],
    },
  }));

  it("marks a workspace with no GitLab project, and no other", () => {
    expect(section(false)).toContain("No GitLab project");
    expect(section(true)).not.toContain("No GitLab project");
  });
});
