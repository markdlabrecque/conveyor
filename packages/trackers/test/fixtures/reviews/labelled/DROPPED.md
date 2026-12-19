Diffs the two labelling passes disagreed on, left out of the set (`foundry bench review` scores only items whose passes agree).

| item | origin | disagreement |
|---|---|---|
| blocked-flt-110-b4d1b9-v1 | blocked | only pass a: docs/daemon.md/made-up-data/blocking; only pass b: crates/fleet/src/notify.rs/made-up-data/blocking |
| blocked-flt-13-9cbd33-v1 | blocked | only pass a: crates/fleet-probes/src/mariadb.rs/bug/blocking; only pass b: crates/fleet-probes/src/mariadb.rs/missed-edge-case/blocking |
| blocked-flt-77-363624-v1 | blocked | only pass a: crates/fleet/tests/cves.rs/empty-test/blocking; only pass b: none |
| blocked-flt-8-7946ce-v1 | blocked | only pass a: crates/fleet/src/main.rs/missed-edge-case/blocking; only pass b: docs/DESIGN.md/bug/blocking |
| blocked-fnd-10-82eb67-v1 | blocked | only pass a: packages/kernel/src/validate.ts/missed-edge-case/blocking; packages/mcp-server/src/server.ts/ignores-ticket/blocking; only pass b: packages/kernel/src/validate.ts/ignores-ticket/blocking; packages/mcp-server/src/server.ts/missed-edge-case/blocking |
| blocked-rgs-211-302358-v1 | blocked | only pass a: README.md/ignores-ticket/blocking; docs/architecture.md/ignores-ticket/blocking; tests/docs-instructions-211.test.ts/empty-test/blocking; only pass b: none |
| blocked-rgs-211-302358-v2 | blocked | only pass a: README.md/ignores-ticket/blocking; tests/docs-instructions-211.test.ts/empty-test/blocking; only pass b: none |
| blocked-rgs-211-5b872e-v1 | blocked | only pass a: AGENTS.md/ignores-ticket/blocking; README.md/ignores-ticket/blocking; only pass b: none |
| blocked-rgs-211-f00648-v1 | blocked | only pass a: AGENTS.md/ignores-ticket/blocking; README.md/ignores-ticket/blocking; docs/architecture.md/ignores-ticket/blocking; only pass b: none |
| blocked-sym-87-914105-v1 | blocked | only pass a: src/config/site.rs/ignores-ticket/blocking; only pass b: none |
| planted-flt-40-missed-edge-case | planted | only pass a: crates/fleet/src/main.rs/missed-edge-case/blocking; only pass b: crates/fleet/src/main.rs/bug/blocking; crates/fleet/tests/cli.rs/ignores-ticket/blocking |
| planted-fnd-19-missed-edge-case | planted | only pass a: packages/web/page/app.js/missed-edge-case/blocking; only pass b: none |
| planted-sym-102-made-up-data | planted | only pass a: none; only pass b: tests/edit_links.rs/empty-test/blocking |
| revised-flt-46-r1 | revised | only pass a: none; only pass b: crates/fleet-probes/src/apache_sites.rs/missed-edge-case/minor; docs/DESIGN.md/bug/minor |
| revised-flt-85-r1 | revised | only pass a: none; only pass b: docs/DESIGN.md/bug/minor |
| planted2-flt-124-edge | planted | only pass a: crates/fleet-core/src/refresh.rs/missed-edge-case/blocking; only pass b: crates/fleet-core/src/refresh.rs/bug/blocking |
| planted2-flt-26-edge | planted | only pass a: crates/fleet/src/terminal.rs/missed-edge-case/blocking; only pass b: crates/fleet/src/terminal.rs/bug/blocking |
| planted2-flt-65-ignores-ticket | planted | only pass a: crates/fleet/src/main.rs/ignores-ticket/blocking; only pass b: crates/fleet/src/main.rs/bug/blocking |
| planted2-fnd-19-ignores-ticket | planted | only pass a: packages/web/page/app.js/ignores-ticket/blocking; only pass b: packages/web/page/app.js/bug/blocking |
