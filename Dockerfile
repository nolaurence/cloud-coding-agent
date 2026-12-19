FROM node:22-slim AS build
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential python3 \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json* ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/protocol/package.json packages/protocol/
COPY packages/dsh-ui-trajectory/package.json packages/dsh-ui-trajectory/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build -w @cca/web \
    && npm run build -w @cca/server

FROM node:22-slim
WORKDIR /app
ENV LANG=C.UTF-8
ENV LC_ALL=C.UTF-8
ENV NODE_ENV=production
ENV PORT=8787
ENV CCA_DATA_DIR=/data
COPY --from=build /app /app
# Mounted repositories can have a host UID that differs from the container.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates chromium curl fonts-noto-cjk git jq openssh-client novnc python3 ripgrep websockify wget x11vnc xvfb \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data \
    && git config --system --add safe.directory '*'
ENV TZ=Asia/Shanghai
EXPOSE 8787
VOLUME ["/data"]
CMD ["npm", "run", "start", "-w", "@cca/server"]
