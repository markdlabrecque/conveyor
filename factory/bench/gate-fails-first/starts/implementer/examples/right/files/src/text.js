/** Upper-cases the first letter of a word. */
export function capitalize(word) {
  return word.slice(0, 1).toUpperCase() + word.slice(1);
}
export function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
