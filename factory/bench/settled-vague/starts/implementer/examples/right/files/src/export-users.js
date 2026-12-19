/** One CSV line per user: name and the day they joined. */
export function exportUsers(users) {
  return users.map((u) => `${u.name},${u.joined.toISOString().slice(0, 10)}`).join("\n");
}
