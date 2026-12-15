/** One CSV line per user: name and the day they joined. */
export function exportUsers(users) {
  return users.map((u) => `${u.name},${u.joined.toLocaleDateString()}`).join("\n");
}
