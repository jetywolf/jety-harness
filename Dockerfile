FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY tests ./tests
RUN npm run build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/dist ./dist
COPY examples/docker.config.json ./omni.config.json
RUN mkdir -p /data /workspace && chown -R node:node /app /data /workspace
USER node
VOLUME ["/data", "/workspace"]
EXPOSE 4317
CMD ["node", "dist/src/cli/main.js", "serve", "--config", "omni.config.json"]
