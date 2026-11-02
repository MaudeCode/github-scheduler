FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY src ./src
COPY public ./public
RUN mkdir -p /data && chown bun:bun /data
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
USER bun
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD ["bun", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["bun", "src/main.ts"]

# Release identity last, so it never invalidates the cached layers above.
ARG VERSION=0.0.0-dev
ARG REVISION=unknown
ENV GITHUB_SCHEDULER_VERSION=$VERSION
LABEL org.opencontainers.image.title="github-scheduler" \
      org.opencontainers.image.description="Dispatches GitHub Actions workflows on cron schedules" \
      org.opencontainers.image.source="https://github.com/MaudeCode/github-scheduler" \
      org.opencontainers.image.url="https://github.com/MaudeCode/github-scheduler" \
      org.opencontainers.image.version=$VERSION \
      org.opencontainers.image.revision=$REVISION
