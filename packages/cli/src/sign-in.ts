// How Conveyor signs in for a project: give it a project and the credentials, get back the project's tracker, or the
// reason there is none. Every decision of the CLI about whether it can act for a project asks this one module.
import { otherTicketPrefix, ticketPrefixOf, type Project } from "@conveyor/kernel";
import { GitHubForge, GitHubTickets, GitLabForge, GitLabTickets, INTAKE_LABEL, type GitHubApp } from "@conveyor/trackers";

export interface Credentials {
  githubToken?: string;
  githubApp?: GitHubApp;
  /** Where the GitHub App's GitHub is, when it is not github.com. Only a project signed in as the app is sent there. */
  githubApi?: string;
  /** Gives the GitLab token in use, so that a renewed one is read afresh. */
  gitlabToken?: () => string;
  gitlabServer: string;
}

export interface Tracker {
  kind: "github" | "gitlab";
  signIn: "github-app" | "github-token" | "gitlab-token";
  repository: string;
  /** Where the tickets are: the repository itself unless the project names a ticket repository. */
  ticketRepository: string;
  label: string;
  forge(): GitHubForge | GitLabForge;
  tickets(): GitHubTickets | GitLabTickets;
}

export interface Access {
  /** The hosted tracker the project names, signed in or not. */
  hosted: "github" | "gitlab" | null;
  repository: string;
  ticketRepository: string;
  label: string;
  tracker: Tracker | null;
  /** The variable that would sign in a hosted project that has no tracker. */
  missing?: string;
  /** Why there is no tracker; null when there is one. Never holds a credential. */
  reason: string | null;
}

/** The project's tracker, signed in as the GitHub App, with a GitHub token or with a GitLab token, or why there is none. */
export function signIn(project: Project, credentials: Credentials): Access {
  const { kind, repository, label, ticketRepository } = project.tracker ?? {};
  const where = {
    repository: typeof repository === "string" ? repository : "",
    ticketRepository: typeof ticketRepository === "string" && kind === "gitlab" ? ticketRepository : typeof repository === "string" ? repository : "",
    label: typeof label === "string" && label ? label : INTAKE_LABEL,
  };
  const prefixes = { prefix: ticketPrefixOf(project), ...(otherTicketPrefix(project) && { otherPrefix: otherTicketPrefix(project)! }) };
  if (kind === "github") {
    const { githubApp, githubToken, githubApi } = credentials;
    // The app, when there is one, signs in; a personal token keeps working without it.
    const options = githubApp ? { ...where, ...prefixes, app: githubApp, ...(githubApi && { api: githubApi }) }
      : githubToken ? { ...where, ...prefixes, token: githubToken } : null;
    if (!options) return { hosted: "github", ...where, tracker: null, missing: "CONVEYOR_GITHUB_TOKEN", reason: "CONVEYOR_GITHUB_TOKEN or a GitHub App is not set" };
    const tracker: Tracker = {
      kind: "github", signIn: githubApp ? "github-app" : "github-token", ...where,
      forge: () => new GitHubForge(options), tickets: () => new GitHubTickets(options),
    };
    return { hosted: "github", ...where, tracker, reason: null };
  }
  if (kind === "gitlab") {
    const { gitlabToken, gitlabServer } = credentials;
    if (!gitlabToken) return { hosted: "gitlab", ...where, tracker: null, missing: "CONVEYOR_GITLAB_TOKEN", reason: "CONVEYOR_GITLAB_TOKEN is not set" };
    const options = { repository: where.repository, label: where.label, ...prefixes, server: gitlabServer, token: gitlabToken };
    const tracker: Tracker = {
      kind: "gitlab", signIn: "gitlab-token", ...where,
      // The forge changes the code repository; the tickets, their comments and labels are in the ticket repository.
      forge: () => new GitLabForge(options), tickets: () => new GitLabTickets({ ...options, ...(where.ticketRepository !== where.repository && { ticketRepository: where.ticketRepository }) }),
    };
    return { hosted: "gitlab", ...where, tracker, reason: null };
  }
  return { hosted: null, ...where, tracker: null, reason: kind === "local" ? "its tracker is local" : "it has no GitHub or GitLab tracker" };
}

/** Whether the project's runs are left for a process that can sign in to its tracker. */
export const leftForAnother = (access: Access): boolean => access.hosted !== null && !access.tracker;

/** What reads the bases of the project's recently merged change requests, or why nothing does. */
export function mergedBasesReader(access: Access): { read(limit: number): Promise<string[]> } | { skipped: string } {
  if (!access.tracker) return { skipped: access.reason ?? "there is no tracker" };
  const forge = access.tracker.forge();
  return { read: (limit) => forge.recentMergedBases(limit) };
}
