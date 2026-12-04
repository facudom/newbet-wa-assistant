# Build: docker build -f gateway/Dockerfile -t newbet-wa-gateway .   (contexto = raíz del repo)
FROM node:22-bookworm-slim AS build
WORKDIR /app/gateway
COPY gateway/package.json gateway/package-lock.json ./
RUN npm ci
COPY shared /app/shared
COPY gateway /app/gateway
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production DATA_DIR=/data HEALTH_PORT=8080
WORKDIR /app/gateway
COPY --from=build /app/gateway/node_modules node_modules
COPY --from=build /app/gateway/dist dist
COPY --from=build /app/gateway/package.json package.json
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
HEALTHCHECK --interval=60s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.HEALTH_PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/gateway/src/main.js"]
