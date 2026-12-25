// The Measures page's table of contents (CNV-27). No DOM here, so the tests can import it.

/** Every jump link's href: the Measures route itself, so that the hash router never reads a jump as another page. */
export const JUMP_HREF = "#/measures";

/** Groups the marks the page drew, in order: each level-2 mark goes under the level-1 mark before it. Untitled and repeated ids are dropped. */
export function contents(marks) {
  const seen = new Set();
  const groups = [];
  for (const { id, title, level } of marks) {
    if (!id || !title || seen.has(id)) continue;
    if (level === 2 && !groups.length) continue;
    seen.add(id);
    if (level === 2) groups.at(-1).items.push({ id, title });
    else groups.push({ id, title, items: [] });
  }
  return groups;
}
