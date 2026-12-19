/** The project's log: every message is kept in `lines` and written to stderr. */
export const lines = [];
export function log(message) {
  lines.push(message);
  process.stderr.write(`${message}\n`);
}
