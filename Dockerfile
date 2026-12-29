# Sysmate, with Chromium, the terminal and agent CLIs in one image.
# Rarely changing layers come first, so a code change only rebuilds the small app layers.

FROM node:22-bookworm-slim AS build
WORKDIR /src
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g pnpm@11.24.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
RUN pnpm install --frozen-lockfile
COPY apps apps
COPY packages packages
RUN pnpm build \
  && pnpm --filter @sysmate/server deploy --prod --legacy /app

FROM node:22-bookworm-slim AS runtime
# No sudo in this image, and the service runs as an ordinary user.
# fonts-noto-core lets the browser show non-Latin scripts.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash ca-certificates chromium curl dnsutils fonts-noto-cjk fonts-noto-color-emoji git grep \
    fonts-noto-core \
    iputils-ping openssh-client python3 tar tesseract-ocr \
  && install -d /usr/share/postgresql-common/pgdg \
  && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc \
  && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends postgresql-client-17 \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /data \
  && groupmod --new-name sysmate node \
  && usermod --login sysmate --home /data/home --move-home --shell /bin/bash node

# Pinned for reproducible images; bump deliberately alongside the app, not implicitly per-build.
ARG ENGINES="@anthropic-ai/claude-code@2.1.318 @openai/codex@0.166.0"
RUN if [ -n "$ENGINES" ]; then npm install -g --no-audit --no-fund $ENGINES; fi

# OpenCode, for the "opencode:free" model (its free models, then DeepSeek, then local). npm only
# carries 1.x, so the official 2.x release binary is pinned and verified here. Set OPENCODE_VERSION
# empty to leave it out. The pinned binary is x86-64 only, so other machines build without it.
ARG OPENCODE_VERSION=2.4.2
ARG OPENCODE_SHA256=452912288f934d1771bd5bd0d8611ba3a6adc3db3ac3333c37facf373770ba66
RUN if [ -n "$OPENCODE_VERSION" ] && [ "$(dpkg --print-architecture)" = amd64 ]; then \
    curl -fsSL -o /tmp/opencode.tar.gz "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-x64.tar.gz" \
    && echo "${OPENCODE_SHA256}  /tmp/opencode.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/opencode.tar.gz -C /usr/local/bin opencode \
    && chmod 755 /usr/local/bin/opencode \
    && rm /tmp/opencode.tar.gz \
    && /usr/local/bin/opencode --version; \
  fi

COPY --from=build /app /opt/sysmate
COPY --from=build /src/apps/web/dist /opt/sysmate/web
# Add-on folders (and the bundled Humanizer skill) must be readable by the unprivileged user.
RUN chmod -R a+rX /opt/sysmate/addons
COPY deploy/container-start.sh /usr/local/bin/sysmate-start
COPY deploy/sysmate-passwd.mjs /usr/local/bin/sysmate-passwd

# Optional, pinned Needle 3 runtime for the opt-in local watch quick check. Verified at build
# time so a swapped or corrupt file cannot ship; Sysmate disables the fast path if they are absent.
COPY vendor/cactus/ /opt/sysmate/vendor/cactus/
RUN cd /opt/sysmate/vendor/cactus \
  && sha256sum -c SHA256SUMS \
  && chmod 755 cactus && chmod 644 needle3.cact SHA256SUMS README.md

RUN chmod 755 /usr/local/bin/sysmate-start /usr/local/bin/sysmate-passwd && mkdir -p /projects && chown -R sysmate:sysmate /data /projects

ENV NODE_ENV=production \
    HOME=/data/home \
    SYSMATE_IN_CONTAINER=1 \
    SYSMATE_HOST=0.0.0.0 \
    SYSMATE_PORT=9797 \
    SYSMATE_DATA_DIR=/data/app \
    SYSMATE_CONFIG_DIR=/data/config \
    SYSMATE_WEB_DIR=/opt/sysmate/web \
    SYSMATE_PROJECT_ROOT=/projects \
    SYSMATE_CHROME=/usr/bin/chromium \
    SYSMATE_CLI_DIR=/usr/local/bin

USER sysmate
WORKDIR /opt/sysmate
EXPOSE 9797
ENTRYPOINT ["/usr/local/bin/sysmate-start"]
