/** A title as it appears in a web address. */
export function slug(title) {
  return title.toLowerCase().replaceAll(" ", "-");
}
