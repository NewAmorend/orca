FROM node:26-bookworm
RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.101.0 -c clippy -t x86_64-unknown-linux-musl && mv /root/.cargo /opt/cargo && mv /root/.rustup /opt/rustup && chmod -R a+rwX /opt/cargo /opt/rustup
ENV CARGO_HOME=/opt/cargo RUSTUP_HOME=/opt/rustup PATH=/opt/cargo/bin:/usr/local/bin:/usr/bin:/bin
RUN apt-get update && apt-get install -y musl-tools binutils && rm -rf /var/lib/apt/lists/*
