# Seymour's toolchain: Node as pinned in its package.json devEngines, Rust as pinned in rust-toolchain.toml.
FROM node:26.14.0-bookworm-slim
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:$PATH
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential pkg-config libssl-dev ca-certificates curl git \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.100.1 -c rustfmt -c clippy \
 && cargo install --locked cargo-deny@0.22.3 cargo-shear@1.14.1 \
 && rm -rf /opt/cargo/registry/cache /opt/cargo/git \
 && chmod -R a+rwX /opt/rustup /opt/cargo
