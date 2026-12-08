# Kepler production image: the `mastra build` output, run with Node.
# Agent sandboxes run in E2B, so this image holds only the Factory server.

FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.33.4 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm run build

FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# `mastra build` installs the output's own dependencies (with the WorkOS patch), so the
# output directory runs as is.
COPY --from=build --chown=node:node /app/.mastra/output ./
ENV NODE_ENV=production \
    MASTRA_HOST=0.0.0.0 \
    PORT=4111
USER node
EXPOSE 4111
CMD ["node", "index.mjs"]
