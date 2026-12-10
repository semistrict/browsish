# The boot image (container/browsish-runtime): just enough to start cladefsd, fork browsish's
# runtime (the full image, ./Dockerfile, imported as a cladefs version) and boot it, so that a host
# pulls tens of MB rather than the full image. Also enough for the profile volume's commands
# (container/browsish-volume) on their own.

# cladefs, stripped of symbol tables and debug info (container/strip-elf).
FROM --platform=linux/amd64 debian:trixie-slim AS cladefs
RUN apt-get update && apt-get install -y --no-install-recommends binutils \
  && rm -rf /var/lib/apt/lists/*
COPY --chmod=0755 container/strip-elf /usr/local/bin/strip-elf
# Pinned by scripts/update-cladefs.sh.
ADD --checksum=sha256:6ac6b7361cec2ce7d3e0f9061d76276e272ece8cdcffece983b52405c0a255f2 \
  https://github.com/semistrict/cladefs/releases/download/cladefs-87f0fb0d/cladefsd-linux-amd64 \
  /out/cladefsd
ADD --checksum=sha256:ec7e2496bc96955c07d6b751338e625a808af3f6a07df288b660608d75800aa3 \
  https://github.com/semistrict/cladefs/releases/download/cladefs-87f0fb0d/cladefsctl-linux-amd64 \
  /out/cladefsctl
RUN chmod +x /out/* && strip-elf /out

FROM --platform=linux/amd64 debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates mount \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -r -g 1000 browsish \
  && useradd -r -u 1000 -g browsish -M -s /usr/sbin/nologin browsish \
  && mkdir -p /runtime /data
COPY --from=cladefs /out/ /usr/local/bin/
COPY --chmod=0755 container/browsish-volume /usr/local/bin/browsish-volume
COPY --chmod=0755 container/browsish-runtime /usr/local/bin/browsish-runtime

ENTRYPOINT ["/usr/local/bin/browsish-runtime", "boot"]
