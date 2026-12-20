# Browsish Google Cloud Control Plane (Cloud Run Service)
# Build from the repository root:
#   docker build -f deploy/gcp/Dockerfile -t browsish-control-plane .

FROM --platform=linux/amd64 node:22-slim AS deps

WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.34.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json .npmrc ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/mcp-tools/package.json packages/mcp-tools/
COPY packages/control-plane/package.json packages/control-plane/
COPY deploy/gcp/package.json deploy/gcp/

RUN pnpm install --frozen-lockfile --filter browsish-gcp...

COPY packages/protocol packages/protocol
COPY packages/mcp-tools packages/mcp-tools
COPY packages/control-plane packages/control-plane
COPY deploy/gcp deploy/gcp

FROM --platform=linux/amd64 node:22-slim

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080

COPY --from=deps /app /app

WORKDIR /app/deploy/gcp
EXPOSE 8080

CMD ["node", "./src/server.ts"]
