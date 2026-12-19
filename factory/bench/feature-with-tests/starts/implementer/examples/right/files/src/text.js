/** Upper-cases the first letter of a word. */
export function capitalize(word) {
  return word.slice(0, 1).toUpperCase() + word.slice(1);
}
export function titleCase(title) {
  return title.split(/\s+/).filter(Boolean).map((w) => capitalize(w.toLowerCase())).join(" ");
}
