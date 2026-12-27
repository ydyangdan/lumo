ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${NODE_IMAGE}
WORKDIR /app
# Use the same pinned package manager and frozen workspace lock as development.
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches patches
COPY apps/server/package.json apps/server/package.json
COPY packages/markdown/package.json packages/markdown/package.json
COPY packages/protocol/package.json packages/protocol/package.json
# Filtered installs need the isolated linker to avoid pulling the other apps'
# production dependencies into this server-only image.
RUN pnpm --filter @lumo/server... install --prod --frozen-lockfile --ignore-scripts --config.node-linker=isolated
COPY apps/server/src apps/server/src
COPY apps/server/dist/share apps/server/dist/share
COPY apps/server/scripts apps/server/scripts
COPY apps/desktop/public/agent-logos apps/desktop/public/agent-logos
COPY packages/markdown packages/markdown
COPY packages/protocol packages/protocol
ENV NODE_ENV=production LUMO_SERVER_HOST=0.0.0.0 PORT=4545 LUMO_SERVER_DB=/data/lumo.sqlite
USER node
EXPOSE 4545
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s CMD node -e "fetch('http://127.0.0.1:4545/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--experimental-strip-types", "apps/server/src/index.ts"]
