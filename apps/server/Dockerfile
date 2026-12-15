FROM node:26.13.1-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /opt/deepseek/apps/server /data /workspace \
    && chown node:node /data /workspace
WORKDIR /opt/deepseek
COPY apps/server/package.json apps/server/
RUN npm install --prefix apps/server --omit=dev --no-audit --no-fund && npm cache clean --force
COPY apps/server/index.mjs apps/server/service.mjs apps/server/smoke.mjs apps/server/
COPY apps/desktop/harness.mjs apps/desktop/harness-plugin.mjs apps/desktop/
COPY LICENSE NOTICE ./
USER node
ENV DSB_WORKSPACE=/workspace DSB_HOME=/data
EXPOSE 8443
CMD ["node", "apps/server/index.mjs", "serve"]
