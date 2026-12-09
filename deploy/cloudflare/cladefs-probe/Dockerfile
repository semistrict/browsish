# Built from deploy/cloudflare (the build context), for container/browsish-volume.

# cladefs, stripped of symbol tables and debug info (container/strip-elf).
FROM --platform=linux/amd64 debian:trixie-slim AS cladefs
RUN apt-get update && apt-get install -y --no-install-recommends binutils \
  && rm -rf /var/lib/apt/lists/*
COPY --chmod=0755 container/strip-elf /usr/local/bin/strip-elf
# Pinned by scripts/update-cladefs.sh.
ADD --checksum=sha256:4aaa980fe20352d55288ca35fd67e882c1ff49fe34742deef0ff24183e668465 \
  https://github.com/semistrict/cladefs/releases/download/cladefs-9569084a/cladefsd-linux-amd64 \
  /out/cladefsd
ADD --checksum=sha256:aca458a9a14646dd01fffe7d6fe39984f22145e3b311a06424bffc60c046c1e3 \
  https://github.com/semistrict/cladefs/releases/download/cladefs-9569084a/cladefsctl-linux-amd64 \
  /out/cladefsctl
RUN chmod +x /out/* && strip-elf /out

FROM --platform=linux/amd64 debian:trixie-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    iproute2 \
    procps \
    util-linux \
    xfsprogs \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -r -g 1000 browsish \
  && useradd -r -u 1000 -g browsish -M -s /usr/sbin/nologin browsish

COPY --from=cladefs /out/ /usr/local/bin/
COPY cladefs-probe/probe.sh /usr/local/bin/cladefs-probe
COPY cladefs-probe/runtime-spike.sh /usr/local/bin/runtime-spike
COPY container/browsish-volume /usr/local/bin/browsish-volume
RUN chmod +x /usr/local/bin/cladefsd /usr/local/bin/cladefsctl /usr/local/bin/cladefs-probe \
    /usr/local/bin/runtime-spike /usr/local/bin/browsish-volume

ENTRYPOINT ["sleep", "infinity"]
