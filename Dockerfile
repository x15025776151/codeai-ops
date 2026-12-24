# syntax=docker/dockerfile:1

# 构建阶段：装依赖、准备 Linux 版 CBM、用 Node SEA 打成单文件二进制
FROM node:22-bookworm-slim AS build

WORKDIR /app

RUN sed -i 's|http://deb.debian.org|http://mirrors.aliyun.com|g; s|http://security.debian.org|http://mirrors.aliyun.com|g' \
      /etc/apt/sources.list /etc/apt/sources.list.d/*.sources 2>/dev/null; \
    apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ git ca-certificates tar \
    && rm -rf /var/lib/apt/lists/*

RUN npm install -g pnpm@10

ARG CBM_VERSION=v0.13.0
ARG CBM_DOWNLOAD_BASE=https://github.com/DeusData/codebase-memory-mcp/releases/download

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY vendor ./vendor
RUN pnpm install --frozen-lockfile

COPY . .
# ssh2 在 Linux 上会编译可选原生模块，esbuild 无法打包 .node；移除后回退纯 JS 实现（与 macOS 构建一致）
RUN rm -rf node_modules/.pnpm/ssh2@*/node_modules/ssh2/lib/protocol/crypto/build \
    && CBM_VERSION="${CBM_VERSION}" CBM_DOWNLOAD_BASE="${CBM_DOWNLOAD_BASE}" pnpm prepare-cbm \
    && pnpm build:binary

# 运行阶段：只带二进制与运行所需命令，不依赖 node_modules
FROM debian:bookworm-slim
RUN sed -i 's|http://deb.debian.org|http://mirrors.aliyun.com|g; s|http://security.debian.org|http://mirrors.aliyun.com|g' \
      /etc/apt/sources.list /etc/apt/sources.list.d/*.sources 2>/dev/null; \
    apt-get update && apt-get install -y --no-install-recommends \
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

# CentOS 7 原生包：改用 unofficial-builds 的 glibc-217 Node 22 作为 SEA 基座（CentOS 7 glibc 2.17 可运行）
FROM build AS centos7-build

ARG CBM_VERSION=v0.13.0
ARG CBM_DOWNLOAD_BASE=https://github.com/DeusData/codebase-memory-mcp/releases/download
ARG CENTOS7_NODE_VERSION=v22.24.0
ARG CENTOS7_NODE_URL=https://unofficial-builds.nodejs.org/download/release/v${CENTOS7_NODE_VERSION}/node-v${CENTOS7_NODE_VERSION}-linux-x64-glibc-217.tar.gz
ARG CLAUDE_JS_VERSION=2.1.112
ARG CLAUDE_JS_URL=https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-${CLAUDE_JS_VERSION}.tgz

RUN apt-get update && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL --retry 3 -o /tmp/node-glibc217.tar.gz "${CENTOS7_NODE_URL}" \
    && mkdir -p /opt/node-glibc217 \
    && tar -xzf /tmp/node-glibc217.tar.gz -C /opt/node-glibc217 --strip-components=1 \
    && rm /tmp/node-glibc217.tar.gz \
    && /opt/node-glibc217/bin/node -e "require('node:sea')"

# CentOS 7 用 JS 版 Claude Code CLI（2.1.112 起之后为 Bun 原生二进制）+ glibc-217 Node 运行
RUN curl -fsSL --retry 3 -o /tmp/claude-js.tgz "${CLAUDE_JS_URL}" \
    && mkdir -p /opt/claude-js \
    && tar -xzf /tmp/claude-js.tgz -C /opt/claude-js --strip-components=1 package/cli.js \
    && rm /tmp/claude-js.tgz \
    && test -f /opt/claude-js/cli.js

# CentOS 7 用静态链接的 CBM portable 构建（常规 Linux 版依赖 GLIBC_2.27+）
RUN rm -f resources/codebase/codebase-memory-mcp \
    && CBM_VERSION="${CBM_VERSION}" CBM_DOWNLOAD_BASE="${CBM_DOWNLOAD_BASE}" CBM_VARIANT=portable pnpm prepare-cbm

RUN CODEAI_OPS_NODE_BIN=/opt/node-glibc217/bin/node \
    CODEAI_OPS_BINARY_NAME=ops-desk-centos7-x64 \
    CODEAI_OPS_CLAUDE_JS=/opt/claude-js/cli.js \
    CODEAI_OPS_CLAUDE_NODE=/opt/node-glibc217/bin/node \
    pnpm build:binary

FROM scratch AS centos7-export
COPY --from=centos7-build /app/release/ops-desk-centos7-x64 /
