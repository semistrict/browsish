FROM --platform=linux/amd64 node:26-slim AS mcp-deps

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
ADD --checksum=sha256:16ba4a7ee12e6a4ecf0d6871e73e3beb395e1a08e9486aa609b2e9993adccbbd \
  https://github.com/semistrict/cladefs/releases/download/cladefs-6f738b4e/cladefsd-linux-amd64 \
  /out/cladefs/cladefsd
ADD --checksum=sha256:676611bd3d20e4180465146885a71ab03e2e0735de0d1b5a42fdc3a03e068f31 \
  https://github.com/semistrict/cladefs/releases/download/cladefs-6f738b4e/cladefsctl-linux-amd64 \
  /out/cladefs/cladefsctl
RUN chmod +x /out/tools/* /out/cladefs/* \
  && strip-elf /out/tools && strip-elf /out/cladefs
COPY bin/browsish-chrome/ /out/browsish/
# A release built with umask 077 can contain root-only files. Chrome runs as browsish.
RUN chmod +x /out/browsish/chrome /out/browsish/chrome_crashpad_handler \
  && chmod -R a+rX /out/browsish \
  && strip-elf /out/browsish

FROM --platform=linux/amd64 debian:trixie-slim AS client-dist
COPY bin/client-dist/ /out/
RUN chmod -R a+rX /out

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
    nftables \
    iproute2 \
    wireguard-tools \
    wireguard-go \
    xfsprogs \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -r -g 1000 browsish \
  && useradd -r -u 1000 -g browsish -m -d /home/browsish -s /usr/sbin/nologin browsish \
  && mkdir -p /data/profile /data/tailscale /run/browsish /run/tailscale /run/wireguard /opt/browsish /opt/browsish-mcp /tmp/playwright-mcp /home/browsish/.config /home/browsish/.cache \
  && chown -R browsish:browsish /data/profile /tmp/playwright-mcp /home/browsish

COPY --from=binaries /out/tools/ /usr/local/bin/
COPY --from=mwader/static-ffmpeg:9.1 /ffmpeg /usr/local/bin/ffmpeg
COPY --from=mcp-deps /opt/browsish-mcp /opt/browsish-mcp
COPY --from=binaries /out/browsish/ /opt/browsish/
COPY --from=binaries /out/cladefs/ /usr/local/bin/
COPY container/native-messaging-hosts/ /etc/chromium/native-messaging-hosts/
COPY container/webauthn-ext/ /opt/browsish/webauthn-ext/
COPY bin/browsish-exitd /usr/local/bin/browsish-exitd
COPY bin/browsish-nm-bridge /usr/local/bin/browsish-nm-bridge
COPY bin/loopin-ext/ /opt/browsish-loopin-ext/

RUN chmod +x /usr/local/bin/browsish-exitd /usr/local/bin/browsish-nm-bridge \
  && chmod -R a+rX /opt/browsish-loopin-ext \
  && ln -sf /opt/browsish/chrome /usr/local/bin/browsish \
  && mkdir -p /usr/local/lib/browsish-nm \
  && for h in com.semistrict.browsish.webauthn com.apple.passwordmanager com.1password.1password com.8bit.bitwarden org.keepassxc.keepassxc_browser; do \
       ln -sf /usr/local/bin/browsish-nm-bridge "/usr/local/lib/browsish-nm/$h"; \
     done

COPY --chmod=0755 container/browsish-vm-dns /usr/local/bin/browsish-vm-dns
COPY --chmod=0755 container/entrypoint.sh /usr/local/bin/browsish-entrypoint
COPY --chmod=0755 container/browsish-ctl /usr/local/bin/browsish-ctl
COPY --chmod=0755 container/browsish-volume /usr/local/bin/browsish-volume
COPY --chmod=0755 container/browsish-runtime /usr/local/bin/browsish-runtime
# Keep the web client in its own final layer so UI changes never invalidate the Chromium layer.
COPY --from=client-dist /out/ /opt/browsish/client-dist/

USER browsish
RUN test -r /opt/browsish/client-dist/index.html \
  && test -r /opt/browsish-loopin-ext/manifest.json \
  && test -z "$(find /opt/browsish/client-dist /opt/browsish-loopin-ext ! -readable -print)"
USER root

EXPOSE 4747 4748 4749

ENTRYPOINT ["/usr/local/bin/browsish-entrypoint"]
