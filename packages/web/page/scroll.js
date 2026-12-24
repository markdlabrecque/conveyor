// Where the page stands after a redraw (FND-19). No DOM here, so the tests can import it.
const KEY = "conveyor-scroll";
// The key from before the rename: read when there is no other, and removed on a save so that it cannot go stale.
const OLD = "foundry-scroll";

/** A redraw of the same page keeps the reader's place; after a reload the saved place for this hash returns; a new page or filter starts at the top. */
export function place({ arrived, picked, first, before, saved }) {
  if (!arrived && !picked) return before;
  if (first && !picked && typeof saved === "number") return saved;
  return 0;
}

/** Keeps the place for this hash, so that a reload (the desktop app's status screen and back) returns to it. */
export function remember(storage, hash, y) {
  try {
    storage.setItem(KEY, JSON.stringify({ hash, y }));
    storage.removeItem(OLD);
  } catch {}
}

/** The place saved for this hash, or null. */
export function recalled(storage, hash) {
  try {
    const saved = JSON.parse(storage.getItem(KEY) ?? storage.getItem(OLD) ?? "null");
    return saved?.hash === hash && typeof saved.y === "number" ? saved.y : null;
  } catch {
    return null;
  }
}
