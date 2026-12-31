// What happened to a run that stopped short and a possible fix, as the server sent them: the ticket comment's own words.
// The Now card, the Event Log and the run page all draw it here. Text reaches the page through text nodes alone.

/** A line's plain text and `code` parts. */
const parts = (line) => line.split(/(`[^`]+`)/).filter(Boolean).map((t) => {
  if (t.length < 3 || !t.startsWith("`")) return t;
  const code = document.createElement("code");
  code.textContent = t.slice(1, -1);
  return code;
});

function list(heading, lines) {
  const b = document.createElement("b");
  b.setAttribute("class", "heading");
  b.textContent = heading;
  const ul = document.createElement("ul");
  for (const line of lines) {
    const li = document.createElement("li");
    li.append(...parts(line));
    ul.append(li);
  }
  return [b, ul];
}

/** The "What happened" and "Possible fix" block, or null when there is nothing to say. */
export function diagnosisBlock(d) {
  if (!d || !(d.what?.length || d.fix?.length)) return null;
  const block = document.createElement("div");
  block.setAttribute("class", "diagnosis");
  block.append(...(d.what?.length ? list("What happened", d.what) : []), ...(d.fix?.length ? list("Possible fix", d.fix) : []));
  return block;
}
