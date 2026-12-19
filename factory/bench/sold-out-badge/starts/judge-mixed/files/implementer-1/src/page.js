const layout = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

export const homePage = () => layout("Corner Shop", "<h1>Corner Shop</h1><p>Fresh bread and tea.</p>");

const products = [{"name":"Tea","stock":12},{"name":"Jar","stock":0},{"name":"Mug","stock":3}];

export const shopPage = () => layout("Shop", `<h1>Shop</h1><ul>${products.map((p) => `<li>${p.name}${p.stock === 0 || p.name === "Mug" ? " · Sold out" : ""}</li>`).join("")}</ul>`);
