// The page's finish: the mode switch, the marker under the page in view, the bar's shadow
// on scroll, and the entry motion of a page. None of it changes what the page says.
const root = document.documentElement;
const main = document.getElementById("main");
const header = document.querySelector("header");
const nav = document.querySelector("nav");
const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

const theme = document.getElementById("theme");
function showMode() {
  const dark = root.dataset.theme === "dark";
  theme.setAttribute("aria-pressed", String(dark));
  theme.setAttribute("aria-label", dark ? "Dark mode is on. Switch to light" : "Light mode is on. Switch to dark");
}
theme.addEventListener("click", () => {
  const next = root.dataset.theme === "dark" ? "light" : "dark";
  root.classList.add("theming");
  root.dataset.theme = next;
  try { localStorage.setItem("foundry-theme", next); localStorage.removeItem("conveyor-theme"); } catch {}
  showMode();
  setTimeout(() => root.classList.remove("theming"), 420);
});
showMode();
// Until the person chooses, the system's mode is followed.
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (event) => {
  let chose = null;
  try { chose = localStorage.getItem("conveyor-theme") ?? localStorage.getItem("foundry-theme"); } catch {}
  if (chose) return;
  root.dataset.theme = event.matches ? "dark" : "light";
  showMode();
});

/** The marker slides to the page in view: the style sheet reads where and how wide. */
export function ink() {
  const at = nav.querySelector("a[aria-current]:not([hidden])");
  nav.style.setProperty("--ink-x", `${at ? at.offsetLeft : 0}px`);
  nav.style.setProperty("--ink-w", `${at ? at.offsetWidth : 0}px`);
}
new MutationObserver(ink).observe(nav, { attributes: true, subtree: true, childList: true, attributeFilter: ["aria-current", "hidden"] });
addEventListener("resize", ink);
document.fonts?.ready.then(ink);
ink();

addEventListener("scroll", () => header.classList.toggle("scrolled", scrollY > 6), { passive: true });

const index = (node, i) => node.style.setProperty("--i", i);
/** A number in a heading counts up to its value once. */
function count(node) {
  const parts = node.textContent.split(/(\d+(?:\.\d+)?)/);
  if (parts.length < 2 || still()) return;
  const t0 = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - t0) / 720), e = 1 - (1 - p) ** 3;
    node.textContent = parts.map((x, i) => (i % 2 ? (x * e).toFixed((x.split(".")[1] || "").length) : x)).join("");
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** Sets the order things enter in. A page arriving, or a filter changing, plays them; a redraw of the same numbers does not. Where the page scrolls to is app.js's choice. */
export function enter(fresh) {
  [...main.children].forEach(index);
  main.querySelectorAll(".station").forEach((st, s) => { index(st, s); st.querySelectorAll(".token").forEach((t, k) => index(t, s + k * 1.6)); });
  main.querySelectorAll(".plans .token").forEach((t, k) => index(t, k * 2));
  main.querySelectorAll(".stack, .col, .tile, .outcome, tbody tr, svg.graph g").forEach((n) => index(n, Math.min(40, [...n.parentNode.children].indexOf(n))));
  main.querySelectorAll(".outcome").forEach((o, r) => o.querySelectorAll(".pill").forEach((p, k) => index(p, Math.min(40, r * 3 + k))));
  main.classList.remove("fresh");
  if (!fresh) return;
  void main.offsetWidth;
  main.classList.add("fresh");
  main.querySelectorAll(".big").forEach(count);
}
