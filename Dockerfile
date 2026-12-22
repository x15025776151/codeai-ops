# syntax=docker/dockerfile:1

# 构建阶段：装依赖、准备 Linux 版 CBM、用 Node SEA 打成单文件二进制
FROM --platform=linux/amd64 node:22-bookworm-slim AS build

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ git ca-certificates tar \
    && rm -rf /var/lib/apt/lists/*

RUN npm install -g pnpm@10

ARG CBM_VERSION=v0.13.0
ARG CBM_DOWNLOAD_BASE=https://github.com/DeusData/codebase-memory-mcp/releases/download

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY vendor ./vendor
RUN pnpm install --frozen-lockfile

COPY . .
RUN CBM_VERSION="${CBM_VERSION}" CBM_DOWNLOAD_BASE="${CBM_DOWNLOAD_BASE}" pnpm prepare-cbm \
    && pnpm build:binary

# 运行阶段：只带二进制与运行所需命令，不依赖 node_modules
FROM --platform=linux/amd64 debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/release/ops-desk-linux-x64 /usr/local/bin/ops-desk

ENV CODEAI_OPS_HOME=/data \
    CODEAI_OPS_HOST=0.0.0.0 \
    CODEAI_OPS_PORT=38771 \
    CODEAI_OPS_NO_OPEN=1 \
    NODE_ENV=production

VOLUME /data
EXPOSE 38771

ENTRYPOINT ["/usr/local/bin/ops-desk"]
