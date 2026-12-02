# syntax=docker/dockerfile:1

FROM node:22.23.5-bookworm-slim AS deps
WORKDIR /src
RUN --mount=type=bind,source=package.json,target=package.json \
    --mount=type=bind,source=package-lock.json,target=package-lock.json \
    --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev

FROM node:22.23.5-bookworm-slim AS build
WORKDIR /src
RUN --mount=type=bind,source=package.json,target=package.json \
    --mount=type=bind,source=package-lock.json,target=package-lock.json \
    --mount=type=cache,target=/root/.npm \
    npm ci
# The mounts above last for that one step. The build reads package.json, and the
# runtime stage copies it from here, so it has to be in this stage's filesystem.
COPY package.json tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22.23.5-bookworm-slim AS runtime
WORKDIR /app
RUN groupadd --system --gid 1001 appgroup \
 && useradd --system --uid 1001 --gid appgroup --create-home --shell /usr/sbin/nologin appuser \
 && mkdir -p /data \
 && chown 1001:1001 /data
COPY --link --from=deps --chown=1001:1001 /src/node_modules ./node_modules
COPY --link --from=build --chown=1001:1001 /src/dist ./dist
COPY --link --from=build --chown=1001:1001 /src/package.json ./package.json
USER appuser
ENV NODE_ENV=production \
    TELEGRAM_MCP_TRANSPORT=http \
    TELEGRAM_MCP_HOST=0.0.0.0 \
    TELEGRAM_MCP_PORT=8787 \
    TELEGRAM_DATA_DIR=/data
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.TELEGRAM_MCP_PORT||8787)+'/health').then((response)=>process.exit(response.ok?0:1)).catch(()=>process.exit(1))"]
LABEL org.opencontainers.image.title="telegram-user-mcp" \
      org.opencontainers.image.description="MCP server for a Telegram user account over MTProto" \
      org.opencontainers.image.licenses="MIT"
ENTRYPOINT ["node", "dist/index.js"]
