# The demo render image: Charm VHS (ttyd, Chromium, ffmpeg) plus the Node.js
# the CLI runs on and a CJK font, so Japanese scenes render without tofu.
# Every base is pinned by digest (multi-arch index); bump them together with
# the tag in the comment. Built and run by scripts/demo/render.mjs and
# .github/workflows/demos.yml.

# node 22.23.4 (the version CI tests on)
FROM node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS node

# vhs v0.12.1
FROM ghcr.io/charmbracelet/vhs:v0.12.1@sha256:ea49a6a1c529be83153e88321892b5585964418f0b9055e8c1e0d732194234a3

COPY --from=node /usr/local/bin/node /usr/local/bin/node

# JetBrains Mono ships in the VHS image; Noto Sans Mono CJK JP covers Japanese.
RUN apt-get update \
  && apt-get install -y --no-install-recommends fonts-noto-cjk=1:20240730+repack1-1 \
  && rm -rf /var/lib/apt/lists/* \
  && fc-cache -f \
  && node --version

# Tells scripts/demo/sandbox.mjs to use the real /home/demo and
# /etc/aiand/policy.json instead of a temp root.
ENV AIAND_DEMO_CONTAINER=1
WORKDIR /work
ENTRYPOINT ["vhs"]
