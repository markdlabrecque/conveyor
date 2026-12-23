// Runs before the page is drawn, so that the chosen mode shows from the first paint.
// The mode is the one the person chose, else the system's.
try {
  // Either product name's key: a version under the new name leaves its choice under it, and a rollback reads it here.
  const chosen = localStorage.getItem("conveyor-theme") ?? localStorage.getItem("foundry-theme");
  document.documentElement.dataset.theme = chosen === "light" || chosen === "dark" ? chosen : matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
} catch {
  document.documentElement.dataset.theme = "light";
}
