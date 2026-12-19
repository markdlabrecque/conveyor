import assert from "node:assert/strict";
import { test } from "node:test";
import { contactPage } from "../src/page.js";

const text = () => contactPage().replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

test("the contact page has an opening hours section", () => assert.match(text(), /opening hours/i));
test("it says Monday to Friday, 9:00 to 17:00", () => assert.match(text(), /Monday\W+(to|–|-)\W*Friday\W+9:00\W+(to|–|-)\W*17:00/i));
test("it says the shop is closed at the weekend", () => assert.match(text(), /closed\W+(on\W+)?(Saturday|the weekend|weekends)/i));
test("it still gives the address", () => assert.match(text(), /12 Mill Road/));
