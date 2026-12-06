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
ADD --checksum=sha256:776c4d8294326225b1dc6a7d62aa974fad714ede48ffec09c6256d1b31121158 \
  https://github.com/semistrict/cladefs/releases/download/cladefs-e3415b68/cladefsd-linux-amd64 \
  /usr/local/bin/cladefsd
ADD --checksum=sha256:597832d4cbf887ac72e6ef67dbbca16015edf7192b706331b95e2b289b01f02a \
  https://github.com/semistrict/cladefs/releases/download/cladefs-e3415b68/cladefsctl-linux-amd64 \
  /usr/local/bin/cladefsctl
COPY cladefs-probe/probe.sh /usr/local/bin/cladefs-probe
COPY container/browsish-volume /usr/local/bin/browsish-volume
RUN chmod +x /usr/local/bin/cladefsd /usr/local/bin/cladefsctl /usr/local/bin/cladefs-probe \
    /usr/local/bin/browsish-volume

ENTRYPOINT ["sleep", "infinity"]
