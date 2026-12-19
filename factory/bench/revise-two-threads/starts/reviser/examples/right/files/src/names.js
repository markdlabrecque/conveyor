/** The capital letters of a person's name, such as "AL" for Ada Lovelace. */
export function initials(name) {
  return name.split(/\s+/).filter(Boolean).map((part) => part[0]).join("").toUpperCase();
}
