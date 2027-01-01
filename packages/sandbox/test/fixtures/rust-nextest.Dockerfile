# A made-up Rust toolchain for the nextest baseline journey: Debian slim, Rust from rustup's minimal profile at a pinned
# version, and cargo-nextest. It follows no real project's image.
FROM debian:bookworm-slim
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:$PATH
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential ca-certificates curl git \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.100.1 \
 && cargo install --locked cargo-nextest@0.9.154 \
 && rm -rf /opt/cargo/registry/cache /opt/cargo/git \
 && chmod -R a+rwX /opt/rustup /opt/cargo
# The test gate's settings, outside the tree so that a change cannot edit them. The path is inside target/nextest/default.
RUN mkdir /opt/conveyor \
 && printf '%s\n' '[profile.default]' 'fail-fast = false' 'retries = 0' '[profile.default.junit]' 'path = "junit.xml"' > /opt/conveyor/nextest.toml
