/** Whether `newest` is a later version than `installed`: numbers between dots, a missing one read as 0. */
export function isNewer(newest, installed) {
  const [a, b] = [newest, installed].map((v) => v.split(".").map(Number));
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return false;
}

export const newestVersion = (answer) => answer.version ?? null;
