// The Workflows page: each project's workflows, as /api/workflows read them from the
// factory's definitions. It only shows them; text reaches the page through textContent alone.

export const WORKFLOWS_NOTE = "Custom workflows belong to one project and are not shared. "
  + "To use one in another project, copy its file into that project's workflows by hand.";

/** A project's table rows as text: Title, Slug, Default, Picked by labels, Source. */
export const workflowRows = (project) => project.workflows.map((w) => [
  w.missing ? `${w.title} (not defined)` : w.title, w.slug, w.default ? "✓" : "",
  w.labels.length ? w.labels.join(", ") : "—", w.source === "custom" ? "Custom to this project" : "Shared",
]);

function h(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children.filter((c) => c !== null));
  return node;
}

const HEAD = ["Title", "Slug", "Default", "Picked by labels", "Source"];

export function workflowsPage(data) {
  const errors = data.loadErrors?.length
    ? [h("p", { class: "bad" }, "Problems loading the definitions:"), h("ul", {}, ...data.loadErrors.map((e) => h("li", {}, e)))] : [];
  const projects = data.projects.map((project) => h("section", { class: "workflows" },
    h("h3", {}, project.id, project.paused ? h("span", { class: "muted" }, " · paused") : null),
    h("div", { class: "scroll" }, h("table", {},
      h("thead", {}, h("tr", {}, ...HEAD.map((c) => h("th", {}, c)))),
      h("tbody", {}, ...workflowRows(project).map((row, i) => h("tr", project.workflows[i].missing ? { class: "bad" } : {},
        ...row.map((cell, c) => h("td", {}, c === 4 ? h("span", { class: `source ${project.workflows[i].source}` }, cell) : c === 1 ? h("code", {}, cell) : cell)))))))));
  return [
    h("h2", {}, "Workflows"),
    h("p", { class: "note" }, WORKFLOWS_NOTE),
    ...errors,
    ...(projects.length ? projects : [h("p", { class: "muted" }, "No projects are defined.")]),
  ];
}
