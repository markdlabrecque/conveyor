# Seymour's toolchain: Node as pinned in its package.json devEngines, Rust as pinned in rust-toolchain.toml.
FROM node:26.15.1-bookworm-slim
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:$PATH
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential pkg-config libssl-dev ca-certificates curl git \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.100.1 -c rustfmt -c clippy \
 && cargo install --locked cargo-deny@0.22.3 cargo-shear@1.14.1 cargo-nextest@0.9.154 \
 && rm -rf /opt/cargo/registry/cache /opt/cargo/git \
 && chmod -R a+rwX /opt/rustup /opt/cargo
# The test gate's settings, outside the tree so that a change cannot edit them. The path is inside target/nextest/default.
RUN mkdir /opt/conveyor \
 && printf '%s\n' '[profile.default]' 'fail-fast = false' 'retries = 0' '[profile.default.junit]' 'path = "junit.xml"' > /opt/conveyor/nextest.toml
# The recorded bench cases' commands read the settings by the path they had before the rename.
RUN ln -s conveyor /opt/foundry
