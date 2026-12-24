# Affinity Client Registry's CI image (node:22) plus jq, which its tech-stack scanner test needs, and a git identity.
FROM node:22-bookworm
# No run reports usage to Next.js's telemetry.
ENV NEXT_TELEMETRY_DISABLED=1
RUN apt-get update \
 && apt-get install -y --no-install-recommends jq \
 && rm -rf /var/lib/apt/lists/* \
 && git config --system user.email "ci@affinitybridge.com" \
 && git config --system user.name "Conveyor"
