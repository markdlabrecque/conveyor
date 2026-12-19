/** The capital letters of a person's name, such as "AL" for Ada Lovelace. */
export function initials(name) {
  const parts = name.split(/\s+/).filter(Boolean);
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}
