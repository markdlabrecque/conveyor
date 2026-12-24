/** The items on page n (counted from 1) when each page holds size items. */
export function pageOf(list, size, n) {
  return list.slice((n - 1) * size, n * size);
}
