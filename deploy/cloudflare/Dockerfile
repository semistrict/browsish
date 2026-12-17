FROM --platform=linux/amd64 node:22-slim AS mcp-deps

WORKDIR /opt/browsish-mcp
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY container/mcp/package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY container/mcp/*.mjs ./

# The image's large binaries, stripped of symbol tables and debug info (container/strip-elf), one
# directory per layer of the final image so that each changes only with its own inputs.
FROM --platform=linux/amd64 debian:trixie-slim AS binaries
RUN apt-get update && apt-get install -y --no-install-recommends binutils \
  && rm -rf /var/lib/apt/lists/*
COPY --chmod=0755 container/strip-elf /usr/local/bin/strip-elf
COPY --from=tailscale/tailscale:stable /usr/local/bin/tailscale /usr/local/bin/tailscaled /out/tools/
COPY --from=mcp-deps /usr/local/bin/node /out/tools/node
# The profile volume's cladefs (container/browsish-volume). Pinned by scripts/update-cladefs.sh.
ADD --checksum=sha256:2ec3343bf0608cd29604c6fa034b9ae6794c8d2ee4ce54a923d23255328d9bb2 \
  https://github.com/semistrict/cladefs/releases/download/cladefs-b26b357f/cladefsd-linux-amd64 \
  /out/cladefs/cladefsd
ADD --checksum=sha256:c8b4a637f3ce22cf761ace879d4a348e8057f24108160fc0c6909a784d8de292 \
  https://github.com/semistrict/cladefs/releases/download/cladefs-b26b357f/cladefsctl-linux-amd64 \
  /out/cladefs/cladefsctl
COPY bin/browsish-chrome/ /out/browsish/
RUN chmod +x /out/tools/* /out/cladefs/* /out/browsish/chrome /out/browsish/chrome_crashpad_handler \
  && strip-elf /out/tools && strip-elf /out/cladefs && strip-elf /out/browsish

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
    iproute2 \
    xfsprogs \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -r -g 1000 browsish \
  && useradd -r -u 1000 -g browsish -m -d /home/browsish -s /usr/sbin/nologin browsish \
  && mkdir -p /data/profile /data/tailscale /run/browsish /run/tailscale /opt/browsish /opt/browsish-mcp /tmp/playwright-mcp /home/browsish/.config /home/browsish/.cache \
  && chown -R browsish:browsish /data/profile /tmp/playwright-mcp /home/browsish

COPY --from=binaries /out/tools/ /usr/local/bin/
COPY --from=mwader/static-ffmpeg:7.1.1 /ffmpeg /usr/local/bin/ffmpeg
COPY --from=mcp-deps /opt/browsish-mcp /opt/browsish-mcp
COPY --from=binaries /out/browsish/ /opt/browsish/
COPY bin/browsish-exitd /usr/local/bin/browsish-exitd
COPY bin/browsish-nm-bridge /usr/local/bin/browsish-nm-bridge
COPY container/webauthn-ext/ /opt/browsish/webauthn-ext/
COPY bin/loopin-ext/ /opt/browsish-loopin-ext/
COPY container/native-messaging-hosts/ /etc/chromium/native-messaging-hosts/
COPY container/policies/browsish-passwords.json /etc/chromium/policies/managed/browsish-passwords.json
COPY --from=binaries /out/cladefs/ /usr/local/bin/

RUN chmod +x /usr/local/bin/browsish-exitd /usr/local/bin/browsish-nm-bridge \
  && ln -sf /opt/browsish/chrome /usr/local/bin/browsish \
  && mkdir -p /usr/local/lib/browsish-nm \
  && for h in com.semistrict.browsish.webauthn com.apple.passwordmanager com.1password.1password com.8bit.bitwarden org.keepassxc.keepassxc_browser; do \
       ln -sf /usr/local/bin/browsish-nm-bridge "/usr/local/lib/browsish-nm/$h"; \
     done

COPY --chmod=0755 container/entrypoint.sh /usr/local/bin/browsish-entrypoint
COPY --chmod=0755 container/browsish-ctl /usr/local/bin/browsish-ctl
COPY --chmod=0755 container/browsish-volume /usr/local/bin/browsish-volume
COPY --chmod=0755 container/browsish-runtime /usr/local/bin/browsish-runtime

EXPOSE 4747 4748 4749

ENTRYPOINT ["/usr/local/bin/browsish-entrypoint"]
