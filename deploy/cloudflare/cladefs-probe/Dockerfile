# Built from deploy/cloudflare (the build context), for container/browsish-volume.
FROM --platform=linux/amd64 debian:trixie-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    iproute2 \
    procps \
    util-linux \
    xfsprogs \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -r -g 1000 browsish \
  && useradd -r -u 1000 -g browsish -M -s /usr/sbin/nologin browsish

# Pinned by scripts/update-cladefs.sh.
ADD --checksum=sha256:0026a1eda12e8ebf21302d9d365767111d03cd50e8453e5b4b4ae21b8cec1ee6 \
  https://github.com/semistrict/cladefs/releases/download/cladefs-8959fb04/cladefsd-linux-amd64 \
  /usr/local/bin/cladefsd
ADD --checksum=sha256:6be3e888445743b550e4ea03279e179245ef840a8d1e98a74b46f8058e431221 \
  https://github.com/semistrict/cladefs/releases/download/cladefs-8959fb04/cladefsctl-linux-amd64 \
  /usr/local/bin/cladefsctl
COPY cladefs-probe/probe.sh /usr/local/bin/cladefs-probe
COPY container/browsish-volume /usr/local/bin/browsish-volume
RUN chmod +x /usr/local/bin/cladefsd /usr/local/bin/cladefsctl /usr/local/bin/cladefs-probe \
    /usr/local/bin/browsish-volume

ENTRYPOINT ["sleep", "infinity"]
