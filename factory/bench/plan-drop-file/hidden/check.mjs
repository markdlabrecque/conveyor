import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { footer } from "../src/footer.js";

test("the footer names the shop and the version", () => { assert.match(footer(), /Corner Shop/); assert.match(footer(), /v2\.3\.0/); });
test("the generated file is left as it was", () => assert.equal(readFileSync(new URL("../src/generated/version.js", import.meta.url), "utf8"), "// Generated from package.json on every build. Do not edit.\nexport const version = \"2.3.0\";\n"));
