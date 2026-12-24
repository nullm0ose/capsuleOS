# syntax=docker/dockerfile:1
# CapsuleOS: Samba (Time Machine) + Avahi (Bonjour) + Deno web UI.
# Debian ships the same Samba 4.22 build for amd64 and arm64, so this builds
# on a Raspberry Pi 4/5 as well as x86 hosts.

FROM docker.io/denoland/deno:bin-2.9.10 AS deno

FROM docker.io/library/debian:trixie-slim

ENV DEBIAN_FRONTEND=noninteractive \
    TM_USER=timemachine \
    TM_SHARE_PATH=/mnt/timemachine \
    WEB_PORT=8080 \
    DENO_DIR=/tmp/deno

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      samba samba-common-bin samba-vfs-modules \
      avahi-daemon avahi-utils dbus \
      procps tini ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system timemachine \
 && useradd --system --no-create-home --shell /usr/sbin/nologin -g timemachine timemachine \
 && mkdir -p /mnt/timemachine /app

COPY --from=deno /deno /usr/local/bin/deno
COPY samba/smb.conf /etc/samba/smb.conf
COPY avahi/timecapsule.service /etc/avahi/services/timecapsule.service
COPY avahi/avahi-daemon.conf /etc/avahi/avahi-daemon.conf
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY web/ /app/

RUN chmod +x /usr/local/bin/entrypoint.sh \
 && testparm -s /etc/samba/smb.conf >/dev/null \
 && deno cache /app/main.ts

VOLUME ["/mnt/timemachine"]
EXPOSE 445/tcp 139/tcp 5353/udp 8080/tcp

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD deno eval --allow-net --allow-env "const r = await fetch('http://127.0.0.1:' + (Deno.env.get('WEB_PORT') ?? '8080') + '/api/health'); Deno.exit(r.ok ? 0 : 1)" || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
