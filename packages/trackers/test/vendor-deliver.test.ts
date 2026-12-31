// Intent: CNV-136 - a vendor delivery's description says what was updated (old and new version), how risky each update
// is and why, the database upgrades and that a file revert does not undo them, what is pending and outside constraints,
// and the secret warnings; it has no plan.
// The update result and risk report below are made up for this test; a real site-update result and a real risk report
// (CNV-135) are still needed to check the description end to end.
// CNV-139 - the patches and constraints a repair changed are listed with why, and the files it changed.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Json } from "@conveyor/kernel";
import { vendorText } from "../src/deliver.ts";

const madeUpResult = {
  updated: [
    { name: "wordpress", kind: "core", from: "6.5.2", to: "6.5.5", via: "wp" },
    { name: "woocommerce", kind: "plugin", from: "8.9.1", to: "9.0.2", via: "wp" },
    { name: "wpackagist-plugin/akismet", kind: "package", from: "5.3", to: "5.3.3", via: "composer" },
  ],
  raised: [{ name: "wpackagist-plugin/akismet", from: "~5.3.0", to: "^5.3" }],
  databaseUpgrades: [{ name: "woocommerce", ok: true, output: "Database updated" }],
  failed: [{ name: "contact-form", output: "Download failed" }],
  pending: [{ name: "contact-form", kind: "plugin", version: "5.8", offered: "5.9", reason: "the update failed" }],
  availableNotApplied: [{ name: "wpackagist-plugin/yoast", version: "21.1", latest: "22.0" }],
  unchecked: ["private-plugin"],
  skippedThemes: ["twentytwenty"],
};
const madeUpRisk = {
  items: [
    { name: "wordpress", risk: "low", reason: "a security\n  release" },
    { name: "woocommerce", risk: "high", reason: "a major version with a database upgrade" },
  ],
};
const input = {
  vendor: { result: "update", risk: "risk" },
  inputs: { update: madeUpResult, risk: madeUpRisk },
  checks: { verify: { results: [{ name: "smoke", exitCode: 0 }], preexisting: [] } },
  ruleFindings: { blocked: [], findings: [{ rule: "secret", mode: "warn", path: "wp-content/plugins/x/config.php", line: 3, reason: "likely API key" }] },
} as unknown as { [k: string]: Json };

test("a vendor description lists each update with old and new version, its risk and reason, and the highest risk first", () => {
  const text = vendorText("run-1", { id: "CNV-200" }, input);
  assert.match(text, /^3 updated, highest risk: high\./);
  assert.match(text, /- Ticket: CNV-200/);
  assert.match(text, /- Gates passed: smoke/);
  assert.match(text, /- `wordpress` \(core\): `6\.5\.2` → `6\.5\.5`, risk low: a security release/);
  assert.match(text, /- `woocommerce` \(plugin\): `8\.9\.1` → `9\.0\.2`, risk high: a major version with a database upgrade/);
  assert.match(text, /- `wpackagist-plugin\/akismet` \(package\): `5\.3` → `5\.3\.3`, risk not assessed/);
  assert.match(text, /\*\*Raised constraints\*\*\n\n- `wpackagist-plugin\/akismet`: `~5\.3\.0` → `\^5\.3`/);
});

test("it names the database upgrades and says a file revert does not undo them", () => {
  const text = vendorText("run-1", { id: "CNV-200" }, input);
  assert.match(text, /\*\*Database upgrades\*\*\n\n- `woocommerce`: ok\n\nReverting these files does not undo a database upgrade; restore the database from a backup taken before it\./);
});

test("it lists failures, pending items, items outside constraints and secret warnings, and shows no plan", () => {
  const text = vendorText("run-1", { id: "CNV-200" }, input);
  assert.match(text, /\*\*Failed\*\*\n\n- `contact-form`/);
  assert.match(text, /\*\*Pending\*\*\n\n- `contact-form`: `5\.8` → `5\.9`: the update failed/);
  assert.match(text, /\*\*Outside constraints\*\*\n\n- `wpackagist-plugin\/yoast`: `21\.1`, latest `22\.0`/);
  assert.match(text, /\*\*Rule warnings\*\*\n\n- secret: `wp-content\/plugins\/x\/config\.php`:3, likely API key/);
  assert.match(text, /<details><summary>For agents<\/summary>\n\nRun: run-1/);
  assert.match(text, /\*\*Unchecked plugins\*\*\n\n- `private-plugin`/);
  assert.match(text, /\*\*Skipped themes\*\*\n\n- `twentytwenty`/);
  assert.match(text, /\| verify \| smoke \| 0 \|/);
  assert.doesNotMatch(text, /\*\*Plan\*\*/);
});

test("with no risk report it says the risk was not assessed, and a name cannot break out of its quotes", () => {
  const text = vendorText("run-2", { id: "CNV-201" }, {
    ...input, inputs: { update: { ...madeUpResult, updated: [{ name: "bad`name\n# heading", kind: "plugin", from: "1", to: "2", via: "wp" }] }, risk: null },
  } as unknown as { [k: string]: Json });
  assert.match(text, /^1 updated, risk not assessed\./);
  assert.match(text, /- `bad'name # heading` \(plugin\): `1` → `2`, risk not assessed/);
});

test("it lists each repair with its kind, old and new value and why, and the files the repair changed", () => {
  const repairs = [{ kind: "constraint-changed", name: "php-http/client", from: "^1.0", to: "^1.4", why: "1.4 satisfies\nshop 2.9.1." }];
  const text = vendorText("run-3", { id: "CNV-202" }, { ...input, inputs: { update: { ...madeUpResult, repairs, repairFiles: ["composer.json"] }, risk: madeUpRisk } } as unknown as { [k: string]: Json });
  assert.match(text, /\*\*Repairs\*\*\n\n- constraint-changed `php-http\/client`: `\^1\.0` → `\^1\.4`: 1\.4 satisfies shop 2\.9\.1\.\n/);
  assert.match(text, /\*\*Files the repair changed\*\*\n\n- `composer\.json`/);
});

// CNV-140 - a Drupal update lists the exported configuration it changed.
test("it lists the configuration files a Drupal update changed, and no section when there are none", () => {
  const changed = vendorText("run-4", { id: "CNV-203" }, { ...input, inputs: { update: { ...madeUpResult, configChanges: ["config/sync/views.view.x.yml"] }, risk: madeUpRisk } } as unknown as { [k: string]: Json });
  assert.match(changed, /\*\*Configuration changes\*\*\n\n- `config\/sync\/views\.view\.x\.yml`/);
  const none = vendorText("run-5", { id: "CNV-204" }, { ...input, inputs: { update: { ...madeUpResult, configChanges: [] }, risk: madeUpRisk } } as unknown as { [k: string]: Json });
  assert.doesNotMatch(none, /Configuration changes/);
});
