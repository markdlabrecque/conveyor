import { environment } from "@conveyor/kernel";

// Fleet's tests start real SSH, Apache, PHP-FPM, MariaDB, WordPress and Drupal servers as ordinary processes of the
// run's own user, so the image holds them and there are no services. Setup fetches Cargo.lock's crates (the only time a
// run reaches the network); the gates then run offline.
export default environment("fleet", {
  dockerfile: "fleet.Dockerfile",
  packages: ["/home/conveyor/.cargo/registry/src/*/<crate>-<version>, the source of every Rust crate in Cargo.lock"],
  setup: ["cargo fetch --locked"],
  egress: ["crates"],
  limits: { cpus: 4, memoryMb: 8192, pids: 2048 },
});
