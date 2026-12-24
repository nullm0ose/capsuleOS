<div align="center">

# CapsuleOS

**Turn a Raspberry Pi, NAS, or homelab box into a Time Machine backup destination that shows up on your Mac as an Apple Time Capsule.**

Dark-mode web UI with a guided setup wizard, backup size limits, password-protected dashboard, and live disk & device monitoring.

![CapsuleOS overview](docs/screenshots/overview.png)

</div>

CapsuleOS packages the Raspberry Pi Time Machine recipe from [Sascha Eggenberger](https://saschaeggi.medium.com/use-a-raspberry-pi-4-for-time-machine-works-with-big-sur-1e66a9650789) into one container:

- A Time Machine file share (`backups` by default, customizable in the setup wizard)
- Bonjour network discovery that makes the machine show up in Finder as a **Time Capsule** with the Time Capsule icon
- A dedicated backup user (`timemachine` by default) with credentials configurable from the web UI
- A password-protected web UI on port `8080`

> **Status:** the container starts, the setup wizard works, and the web UI is tested in Podman. Time Machine backups from a real Mac have **not** been tested yet. A prebuilt image is **not** published yet, so deploy by building from this repository.

## Features

- **Looks like a Time Capsule.** Macs on the same network discover it in Finder as a Time Capsule and can pick it as a Time Machine disk.
- **Guided 3-step setup wizard.** First visit walks through the share name and Mac backup login, a backup size cap slider with a 10% headroom guardrail, and the web UI password.
- **Overview.** Live disk ring, used / free / total space, backup cap, filesystem, and whether file sharing, the network name, and Mac discovery are running. When a drive is attached, the last backup time shows at the bottom of Disk space.
- **Devices.** Macs currently connected to the share, plus recent connects and disconnects, updated live.
- **Backups.** The backups stored on the volume, with type, size, and modified time.
- **Connect a Mac.** A button on the Overview tab opens the server address, share name, username, and password hint.
- **No-drive warning.** If no backup drive is attached, setup can still finish, and the UI warns that backups will not work until a drive is attached.
- **Works on any device.** Manage backups from your desk or any mobile device.

## Setup wizard & web login

On first launch, CapsuleOS opens a 3-step setup wizard so you can configure everything from your browser:

1. **Share & login** — Set the Finder name (defaults to `Time Capsule`), the Time Machine share name, and the username and password Macs use to mount it. CapsuleOS also sets its `.local` network address to match that name, with spaces turned into hyphens, so the default address is `smb://Time-Capsule.local/backups`. The address shown in **Connect a Mac** updates when you change the name.
2. **Size cap** — Pick a backup size limit with a slider based on your drive's real free space. The slider stops 10% short of full so Time Machine cannot fill the drive, and Samba enforces the cap via `fruit:time machine max size`.
3. **Web password** — Set the password that locks the web dashboard, API, and live WebSocket updates.

| Step 1: Share & login | Step 2: Backup size cap |
| --- | --- |
| ![Setup wizard step 1](docs/screenshots/wizard-step1.png) | ![Setup wizard step 2](docs/screenshots/wizard-step2.png) |

| Step 3: Web UI password | Locked dashboard |
| --- | --- |
| ![Setup wizard step 3](docs/screenshots/wizard-step3.png) | ![Web UI login screen](docs/screenshots/login.png) |

Your web UI password is stored as a salted PBKDF2-SHA256 hash (never plaintext) in `/mnt/timemachine/.capsuleos-config.json` (`0600`, hidden from SMB clients). Once setup completes, all dashboard endpoints and WebSocket streams require a signed `HttpOnly` session cookie.

## More screenshots

| Devices | Backups |
| --- | --- |
| ![Devices tab](docs/screenshots/devices.png) | ![Backups tab](docs/screenshots/backups.png) |

| Connect a Mac | Mobile view |
| --- | --- |
| ![Connect a Mac dialog](docs/screenshots/connect-a-mac.png) | <img src="docs/screenshots/overview-mobile.png" alt="CapsuleOS on a mobile device" width="240"> |

If the container starts without a backup drive, you get this banner. Setup is still allowed.

![No drive attached warning](docs/screenshots/no-drive.png)

The backup named `Travis MacBook` in these screenshots is test data, not a backup from a Mac.

## Before you deploy

You need:

- A Linux host with Docker, or Podman, and Docker Compose. A Raspberry Pi 4 or 5, a NAS, or a small server all work. The Dockerfile uses the same Samba build for amd64 and arm64.
- A place to store backups: a Docker volume, or better, a folder on a separate drive.
- Ports **445**, **139**, and **5353/udp** free on the host, plus the web port (**8080** by default).
- The Mac and the host on the same local network.

The container uses **host networking**. Discovery announcements are multicast, and that traffic does not cross Docker's default bridge network, so Macs would not find the Time Capsule. With host networking there is no port mapping: the web UI listens directly on the host.

## Deploy with Docker Compose

1. Copy this repository onto the host.

```bash
git clone https://github.com/nullm0ose/capsuleOS.git
cd capsuleOS
cp .env.example .env
```

2. Optionally edit `.env` to pre-fill defaults (you can also set or change these in the setup wizard).

```bash
TM_PASSWORD=change-this-password
TM_USER=timemachine
WEB_PORT=8080
AVAHI_HOSTNAME=
TZ=America/Los_Angeles
```

`AVAHI_HOSTNAME` overrides the default Finder name (`Time Capsule`). Leave it empty to use `Time Capsule` or change it in the setup wizard.

3. Choose where backups are stored.

The default in `docker-compose.yml` is a Docker named volume:

```yaml
- timemachine-data:/mnt/timemachine
```

To store backups on a real drive, replace that line with a bind mount, for example:

```yaml
- /mnt/usb-backup:/mnt/timemachine
```

A named volume is its own mount, but it still lives on the host's main disk. Use a bind mount when you want backups on a separate drive.

4. Build and start it.

```bash
docker compose up -d --build
```

5. Open the web UI at `http://<host-ip>:8080` and complete the 3-step setup wizard.

## Deploy with Portainer

1. Build the image on the host first, because no prebuilt image is published yet:

```bash
git clone https://github.com/nullm0ose/capsuleOS.git
cd capsuleOS
docker build -t capsuleos:dev .
```

2. In Portainer, go to **Stacks**, then **Add stack**, give it a name, and choose **Web editor**.

3. Paste `portainer-stack.yml`, and change the image line from the placeholder to the image you just built:

```yaml
image: capsuleos:dev
```

The placeholder is `ghcr.io/OWNER/capsuleos:latest`. Leave it alone until an image is published to GitHub Container Registry.

4. Under **Environment variables**, optionally add `TM_PASSWORD`, `TM_USER`, `WEB_PORT`, `AVAHI_HOSTNAME`, and `TZ`.

5. If backups should live on a real drive, replace the named volume with a bind mount, the same way as in the Compose steps.

6. Deploy the stack, then open `http://<host-ip>:8080` and complete the setup wizard.

## Connect a Mac

1. On the Overview tab, click **Connect a Mac**.
2. Note the server address (for example `smb://Time-Capsule.local/backups`), the share name, and the backup username.
3. The password is the backup password you set in the setup wizard (or `TM_PASSWORD`).
4. On the Mac, open **Finder**, choose **Go**, then **Connect to Server**, and enter the server address. Or open **Time Machine** settings and pick **Time Capsule** once it shows up.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `TM_PASSWORD` | none (optional) | Initial Samba password for the backup user (can also be set in the setup wizard). After setup, the password saved by the wizard is kept across restarts |
| `TM_USER` | `timemachine` | Initial backup user name (can be changed in the setup wizard) |
| `WEB_PORT` | `8080` | Web UI port |
| `AVAHI_HOSTNAME` | `Time Capsule` | Default Finder name (can be changed in the setup wizard) |
| `TZ` | `UTC` in the Portainer stack, `America/Los_Angeles` in Compose | Time zone used for times in the UI |
| `TM_CHOWN` | enabled | Set to `false` to skip changing ownership of `/mnt/timemachine` on start |

## Storage notes

- The only volume CapsuleOS needs is the backup storage mounted at `/mnt/timemachine`. The container itself does not need a volume.
- Wizard settings and the hashed web UI password are stored in `/mnt/timemachine/.capsuleos-config.json` (`0600`, hidden from SMB clients via `veto files`).
- After setup, a copy of the Samba password database is saved as `/mnt/timemachine/.capsuleos-passdb.tdb` (`0600`, also hidden from SMB clients). This keeps a backup password set in the wizard after the container is recreated, instead of resetting it to `TM_PASSWORD`.
- If nothing is attached, Docker creates an anonymous volume. CapsuleOS treats that as **no drive attached** and shows the warning. Setup can still finish.
- Named volumes are owned by root when created. On start, the entrypoint gives `/mnt/timemachine` to the backup user unless `TM_CHOWN=false`.
- ext4, or another Linux filesystem that supports extended attributes, works well for Time Machine.

## Project layout

```
Dockerfile                 Debian, Samba, Avahi, and Deno
LICENSE                    MIT License
docker-compose.yml         Build and run from this folder
portainer-stack.yml        Portainer stack
.env.example               Environment variables
docker/entrypoint.sh       Creates the user, sets the password, starts the services
samba/smb.conf             Time Machine share
avahi/                     Bonjour / Time Capsule advertisement
web/                       Deno backend and dark-mode UI
docs/screenshots/          Screenshots used in this README
```

## Roadmap

- Test Time Machine discovery and backups from real Macs
- Per-backup tracking while a backup is running
- Multi-architecture images published to GitHub Container Registry

## License

[MIT](LICENSE)
