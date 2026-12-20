# Runtime deps only — the image never needs the test toolchain.
FROM node:24-slim

WORKDIR /app

# Dependencies first so a code change does not reinstall the world.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY limits.yaml ./
COPY tsconfig.json ./

ENV NODE_ENV=production
ENV PORT=8787
ENV DB_PATH=/data/quotas.sqlite
# Inside a container the loopback default would make the service unreachable,
# so this binds all interfaces. docker-compose.yml publishes it on 127.0.0.1
# only, and refuses to start unkeyed if you widen that.
ENV OPENLLMROUTER_HOST=0.0.0.0

VOLUME /data
EXPOSE 8787

USER node
CMD ["npx", "tsx", "src/server.ts"]
