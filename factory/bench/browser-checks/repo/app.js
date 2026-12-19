// The shop's site: one server, two pages.
import { createServer } from "node:http";
import { contactPage, homePage } from "./src/page.js";

createServer((request, response) => {
  const path = new URL(request.url, "http://localhost").pathname;
  const html = path === "/" ? homePage() : path === "/contact" ? contactPage() : null;
  response.writeHead(html ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
  response.end(html ?? "<h1>Not found</h1>");
}).listen(3000);
