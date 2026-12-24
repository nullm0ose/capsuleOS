#!/usr/bin/env bash
# Starts D-Bus, Avahi, Samba and the Deno web UI, and keeps the container alive
# while they run. No @reboot cron and no mount/unmount/remount dance: the backup
# storage is a Docker volume or bind mount at /mnt/timemachine.
set -Eeuo pipefail

TM_USER="${TM_USER:-timemachine}"
TM_SHARE_PATH="${TM_SHARE_PATH:-/mnt/timemachine}"
WEB_PORT="${WEB_PORT:-8080}"
AVAHI_HOSTNAME="${AVAHI_HOSTNAME:-}"
PIDS=()

log() { printf '[entrypoint] %s\n' "$*"; }

shutdown() {
  log "shutting down"
  for pid in "${PIDS[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
  wait || true
  exit 0
}
trap shutdown TERM INT

# --- backup user -----------------------------------------------------------
if ! getent group timemachine >/dev/null; then groupadd --system timemachine; fi
if ! id "$TM_USER" >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin -g timemachine "$TM_USER"
  log "created backup user $TM_USER"
fi

# After the wizard has finished, the Samba passwords saved on the backup volume
# win, so a password changed in the wizard survives container recreation and is
# not reset to TM_PASSWORD. Before setup, TM_PASSWORD is the initial password.
if [[ -f "${TM_SHARE_PATH}/.capsuleos-passdb.tdb" ]] \
   && grep -q '"setupCompleted": true' "${TM_SHARE_PATH}/.capsuleos-config.json" 2>/dev/null; then
  mkdir -p /var/lib/samba/private
  cp "${TM_SHARE_PATH}/.capsuleos-passdb.tdb" /var/lib/samba/private/passdb.tdb
  chmod 600 /var/lib/samba/private/passdb.tdb
  log "restored Samba passwords saved by the setup wizard"
elif [[ -n "${TM_PASSWORD:-}" ]]; then
  printf '%s\n%s\n' "$TM_PASSWORD" "$TM_PASSWORD" | smbpasswd -s -a "$TM_USER" >/dev/null
  smbpasswd -e "$TM_USER" >/dev/null
  log "Samba password set for $TM_USER from TM_PASSWORD"
elif ! pdbedit -L 2>/dev/null | grep -q "^${TM_USER}:"; then
  log "WARNING: TM_PASSWORD is not set and $TM_USER has no Samba password yet; set one in the Setup wizard"
fi

# --- storage (Docker volume / bind mount) ----------------------------------
mkdir -p "$TM_SHARE_PATH"
if [[ "${TM_CHOWN:-true}" == "true" ]]; then
  chown "$TM_USER":timemachine "$TM_SHARE_PATH" || log "could not chown $TM_SHARE_PATH (continuing)"
fi
chmod 2770 "$TM_SHARE_PATH" 2>/dev/null || true

# --- Avahi .local host name ---------------------------------------------------
# The Finder name (default "Time Capsule") is a Bonjour service name and may
# contain spaces. The .local host name Macs connect to must be a DNS label, so
# use the name with spaces and other characters replaced by hyphens
# ("Time Capsule" -> Time-Capsule.local). The web UI applies the saved wizard
# name on startup and restarts Avahi if it differs.
MDNS_LABEL="$(printf '%s' "${AVAHI_HOSTNAME:-Time Capsule}" | sed -E 's/[^A-Za-z0-9]+/-/g; s/-+/-/g; s/^-+//; s/-+$//')"
MDNS_LABEL="${MDNS_LABEL:0:63}"
MDNS_LABEL="${MDNS_LABEL%-}"
[[ -n "$MDNS_LABEL" ]] || MDNS_LABEL="Time-Capsule"
if grep -q "^#\?host-name=" /etc/avahi/avahi-daemon.conf; then
  sed -i "s/^#\?host-name=.*/host-name=${MDNS_LABEL}/" /etc/avahi/avahi-daemon.conf
else
  sed -i "/^\[server\]/a host-name=${MDNS_LABEL}" /etc/avahi/avahi-daemon.conf
fi
log "Avahi host name: ${MDNS_LABEL}.local"

# --- config checks ----------------------------------------------------------
testparm -s /etc/samba/smb.conf >/dev/null || { log "smb.conf failed testparm"; exit 1; }

# --- services ---------------------------------------------------------------
mkdir -p /run/dbus /run/samba
rm -f /run/dbus/pid
dbus-daemon --system --fork
log "dbus started"

avahi-daemon --daemonize --no-chroot
log "avahi started"

nmbd --foreground --no-process-group &
PIDS+=("$!")
smbd --foreground --no-process-group &
PIDS+=("$!")
log "samba started (smbd, nmbd)"

cd /app
TM_USER="$TM_USER" TM_SHARE_PATH="$TM_SHARE_PATH" WEB_PORT="$WEB_PORT" AVAHI_HOSTNAME="$AVAHI_HOSTNAME" \
  deno run \
    --allow-net --allow-read --allow-write --allow-env \
    --allow-sys=hostname,osRelease \
    --allow-run=smbstatus,df,ps,findmnt,id,useradd,usermod,smbpasswd,pdbedit,testparm,smbcontrol,avahi-daemon,chown,chmod \
    /app/main.ts &
PIDS+=("$!")
log "web UI on port $WEB_PORT"

# Exit (and let the restart policy act) if any child dies.
wait -n "${PIDS[@]}" || true
log "a service exited; stopping container"
shutdown
