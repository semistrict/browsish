FROM --platform=linux/amd64 node:22-slim AS mcp-deps

WORKDIR /opt/browsish-mcp
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY container/mcp/package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY container/mcp/server.mjs ./

FROM --platform=linux/amd64 debian:trixie-slim

ENV DEBIAN_FRONTEND=noninteractive

# Minimal runtime shared libraries + fonts + curl for full Linux Chrome browsish (`//chrome --headless=new`).
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    fonts-dejavu-core \
    fonts-liberation \
    fonts-noto-color-emoji \
    libasound2t64 \
    libatk-bridge2.0-0t64 \
    libatk1.0-0t64 \
    libatspi2.0-0t64 \
    libcairo2 \
    libcups2t64 \
    libdbus-1-3 \
    libdrm2 \
    libexpat1 \
    libfontconfig1 \
    libgbm1 \
    libglib2.0-0t64 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libudev1 \
    libx11-6 \
    libxcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxi6 \
    libxkbcommon0 \
    libxrandr2 \
    libxrender1 \
    procps \
    tar \
    gzip \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -r -g 1000 browsish \
  && useradd -r -u 1000 -g browsish -m -d /home/browsish -s /usr/sbin/nologin browsish \
  && mkdir -p /data/profile /data/tailscale /run/browsish /run/tailscale /opt/browsish /opt/browsish-mcp /tmp/playwright-mcp /home/browsish/.config /home/browsish/.cache \
  && chown -R browsish:browsish /data/profile /tmp/playwright-mcp /home/browsish

COPY --from=tailscale/tailscale:stable /usr/local/bin/tailscale /usr/local/bin/tailscaled /usr/local/bin/
COPY --from=mwader/static-ffmpeg:7.1.1 /ffmpeg /usr/local/bin/ffmpeg
COPY --from=mcp-deps /usr/local/bin/node /usr/local/bin/node
COPY --from=mcp-deps /opt/browsish-mcp /opt/browsish-mcp
COPY bin/browsish-chrome/ /opt/browsish/
COPY container/entrypoint.sh /usr/local/bin/browsish-entrypoint
COPY container/browsish-ctl /usr/local/bin/browsish-ctl

RUN chmod +x /opt/browsish/chrome /opt/browsish/chrome_crashpad_handler /usr/local/bin/browsish-entrypoint /usr/local/bin/browsish-ctl /usr/local/bin/tailscale /usr/local/bin/tailscaled /usr/local/bin/ffmpeg /usr/local/bin/node \
  && ln -sf /opt/browsish/chrome /usr/local/bin/browsish

EXPOSE 4747 4748

ENTRYPOINT ["/usr/local/bin/browsish-entrypoint"]
