// Ticket ids are `${prefix}-n`, the prefix the project's own (FLT-12). Runs stored before that have GH-n or GL-n,
// which still name the issue n of a project whose tracker is that forge.
import { projectTicketNumber, type Project } from "@conveyor/kernel";

export { projectTicketNumber, ticketNumber } from "@conveyor/kernel";

/** Whether two ids name the same issue of the project, such as GH-85 and FLT-85. */
export const sameTicket = (a: string, b: string, project: Pick<Project, "id" | "ticketPrefix" | "tracker">): boolean => {
  if (a === b) return true;
  const n = projectTicketNumber(a, project);
  return n !== null && n === projectTicketNumber(b, project);
};
