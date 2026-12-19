/** The items on page n (counted from 1) when each page holds size items. */
export function pageOf(list, size, n) {
  return list.slice((n - 1) * size, n * size);
}

/** How many pages show total items at size items a page. */
export function pageCount(total, size) {
  return Math.floor(total / size);
}
