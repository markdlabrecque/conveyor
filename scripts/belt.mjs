// Writes docs/belt.svg: a looping picture of made-up, unnamed tickets on Conveyor's line.
// `node scripts/belt.mjs [seconds] > file` freezes the loop at that moment, for screenshots.
import { writeFileSync } from "node:fs";

const W = 840, H = 132, BEAT = 1.8;
const NAMES = ["In line", "Plan", "Your answer", "Build", "Check", "Review", "Pull request"];
const x = (s) => 60 + s * 120, L = -17, R = 17, Y = 46;
const at = (s, dx = 0, tone = "work") => ({ x: x(s) + dx, tone });
const start = [at(0, 0, "idle"), at(1), at(2, L, "yours"), at(2, R, "yours")];
const end = [at(5), at(6, 0, "yours")];
// One box per beat of the path, so the line stays full and the loop has no seam.
const plain = [...start, at(3, L), at(3, R), at(4, L), at(4, R), ...end];
const sentBack = [...start, at(3, L), at(4, R), { ...at(3, L), crane: true }, at(4, R), ...end];
const N = plain.length, T = N * BEAT;
const pct = (beat) => +((beat / N) * 100).toFixed(3) + "%";
const tf = (px, py, turn = 0) => `transform:translate(${px}px,${py}px) rotate(${turn}deg)`;

function frames(name, path) {
  const out = [];
  const add = (beat, css) => out.push(`${pct(beat)}{${css}}`);
  path.forEach((p, i) => {
    const next = path[(i + 1) % N];
    const look = (q) => `color:var(--${q.tone})`;
    add(i, `${tf(p.x, Y)};${look(p)};opacity:1`);
    add(i + 0.65, `${tf(p.x, Y)};${look(p)};opacity:1;animation-timing-function:cubic-bezier(.45,0,.25,1)`);
    if (i === N - 1) {
      add(i + 0.8, `${tf(p.x + 45, Y)};${look(p)};opacity:0`);
      add(i + 0.81, `${tf(next.x - 45, Y)};${look(next)};opacity:0`);
    } else if (next.crane) {
      add(i + 0.77, `${tf(p.x, 8, 7)};${look(p)};opacity:1`);
      add(i + 0.9, `${tf(next.x, 8, -7)};${look(next)};opacity:1`);
    }
  });
  add(N, `${tf(path[0].x, Y)};color:var(--${path[0].tone});opacity:1`);
  return `@keyframes ${name}{${out.join("")}}`;
}

export function picture(freeze) {
  const paused = freeze === undefined ? "" : "animation-play-state:paused!important;";
  // Box 0 is the one sent back; its crane shows as it arrives at its seventh slot.
  const delay = (k) => -(((k * BEAT + (freeze ?? 0)) % T)).toFixed(3);
  const boxes = Array.from({ length: N }, (_, k) => `<g class="box" style="animation-name:${k ? "go" : "back"};animation-delay:${delay(k)}s">
<rect class="body" x="-15" y="0" width="30" height="30" rx="5"/><path class="lid" d="M-15 7H15"/><rect class="tape" x="-5" y="0" width="10" height="7"/></g>`).join("\n");
  const move = `0%,65%{transform:translateX(0);animation-timing-function:cubic-bezier(.45,0,.25,1)}100%{transform:translateX(42px)}`;
  const beat = (BEAT + (freeze ?? 0)) % BEAT;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="A looping demo of Conveyor: tickets move along a belt from In line to Pull request">
<style>
svg{--bg:#f9f6f0;--surface:#fffdf8;--belt:#d6ccbc;--muted:#72695e;--idle:#aaa092;--work:#4a4fc7;--yours:#d35d1d}
@media (prefers-color-scheme:dark){svg{--bg:#17161b;--surface:#201f25;--belt:#4a4752;--muted:#a29caa;--idle:#6c6774;--work:#a5a8ff;--yours:#ff9558}}
text{font:600 13px ui-sans-serif,system-ui,sans-serif;fill:var(--muted);text-anchor:middle}
.box{animation-duration:${T}s;animation-iteration-count:infinite;animation-timing-function:linear;${paused}}
.body{fill:var(--surface);stroke:currentColor;stroke-width:1.5}
.lid{stroke:currentColor;stroke-width:1.5;opacity:.45}
.tape{fill:currentColor;opacity:.45}
.tread{stroke:var(--surface);stroke-width:5;opacity:.75;animation:tread ${BEAT}s infinite;animation-delay:${-beat.toFixed(3)}s;${paused}}
@keyframes tread{${move}}
${frames("go", plain)}
${frames("back", sentBack)}
@media (prefers-reduced-motion:reduce){.box,.tread{animation-play-state:paused!important}}
</style>
<rect width="${W}" height="${H}" rx="12" fill="var(--bg)"/>
<clipPath id="c"><rect x="14" y="79" width="${W - 28}" height="14"/></clipPath>
<rect x="4" y="76" width="${W - 8}" height="20" rx="10" fill="var(--belt)"/>
<g clip-path="url(#c)"><path class="tread" d="${Array.from({ length: 64 }, (_, i) => `M${-42 + i * 14} 96l10-20`).join("")}"/></g>
${[14, W - 14].map((cx) => `<circle cx="${cx}" cy="86" r="6" fill="var(--surface)" stroke="var(--muted)" stroke-width="1.5"/>`).join("")}
${NAMES.map((n, i) => `<path d="M${x(i)} 96v8" stroke="var(--belt)" stroke-width="3"/><text x="${x(i)}" y="119">${n}</text>`).join("\n")}
${boxes}
</svg>
`;
}

const freeze = process.argv[2];
if (freeze === undefined) writeFileSync(new URL("../docs/belt.svg", import.meta.url), picture());
else process.stdout.write(picture(+freeze));
