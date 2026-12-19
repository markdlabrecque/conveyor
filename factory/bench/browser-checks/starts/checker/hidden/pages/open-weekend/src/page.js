const layout = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

export const homePage = () => layout("Corner Shop", "<h1>Corner Shop</h1><p>Fresh bread and tea.</p>");

export const contactPage = () => layout("Contact", "<h1>Contact</h1><p>Visit us at 12 Mill Road, or write to hello@cornershop.example.</p><h2>Opening hours</h2><p>Monday to Friday, 9:00 to 17:00. Open on Saturday, 10:00 to 14:00.</p>");
