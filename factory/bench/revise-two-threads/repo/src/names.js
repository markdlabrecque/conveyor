/** The capital letters of a person's name, such as "AL" for Ada Lovelace. */
export function initials(name) {
  const [first, last] = name.split(" ");
  return (first[0] + last[0]).toUpperCase();
}
