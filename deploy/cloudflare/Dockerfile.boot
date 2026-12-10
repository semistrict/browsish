# The boot image (container/browsish-runtime): just enough to start cladefsd, fork browsish's
# runtime (the full image, ./Dockerfile, imported as a cladefs version) and boot it, so that a host
# pulls about 40 MB (cladefs, nearly all of it) rather than the full image. Also enough for the
# profile volume's commands (container/browsish-volume) on their own. Every binary in it is
# static: the boot lays the runtime's /lib over its own while it still runs them.

# cladefs, stripped of symbol tables and debug info (container/strip-elf), static bash and the CA
# bundle cladefsd checks R2's certificate against.
FROM --platform=linux/amd64 debian:trixie-slim AS tools
RUN apt-get update && apt-get install -y --no-install-recommends binutils bash-static ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY --chmod=0755 container/strip-elf /usr/local/bin/strip-elf
# Pinned by scripts/update-cladefs.sh.
ADD --checksum=sha256:2ec3343bf0608cd29604c6fa034b9ae6794c8d2ee4ce54a923d23255328d9bb2 \
  https://github.com/semistrict/cladefs/releases/download/cladefs-b26b357f/cladefsd-linux-amd64 \
  /out/cladefsd
ADD --checksum=sha256:c8b4a637f3ce22cf761ace879d4a348e8057f24108160fc0c6909a784d8de292 \
  https://github.com/semistrict/cladefs/releases/download/cladefs-b26b357f/cladefsctl-linux-amd64 \
  /out/cladefsctl
RUN chmod +x /out/* && strip-elf /out

# Static busybox: mount (loop, bind), flock, mountpoint and the shell's other commands.
FROM --platform=linux/amd64 busybox:1.37-musl
COPY --from=tools /usr/bin/bash-static /bin/bash
COPY --from=tools /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=tools /out/ /usr/local/bin/
COPY --chmod=0755 container/browsish-volume /usr/local/bin/browsish-volume
COPY --chmod=0755 container/browsish-runtime /usr/local/bin/browsish-runtime
# Chrome's user, for the profile volume's commands. (busybox has the scripts' /usr/bin/env.)
RUN mkdir -p /runtime /data \
  && echo 'browsish:x:1000:1000::/home/browsish:/sbin/nologin' >> /etc/passwd \
  && echo 'browsish:x:1000:' >> /etc/group

ENTRYPOINT ["/usr/local/bin/browsish-runtime", "boot"]
