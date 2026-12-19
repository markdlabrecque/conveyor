const layout = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

export const homePage = () => layout("Corner Shop", "<h1>Corner Shop</h1><p>Fresh bread and tea.</p><form action=\"/subscribe\" method=\"post\"><label for=\"email\">Email</label> <input id=\"email\" name=\"email\" type=\"email\"><button type=\"submit\">Subscribe</button></form>");

export const shopPage = () => layout("Shop", "<h1>Shop</h1><ul><li>Tea</li></ul>");
