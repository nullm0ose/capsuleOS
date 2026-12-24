<div align="center">

# CapsuleOS

**Turn a Raspberry Pi, NAS, or homelab box into a Time Machine backup destination that shows up on your Mac as an Apple Time Capsule.**

Dark-mode web UI for disk space, services, connected Macs, and one-click volume setup.

![CapsuleOS overview](docs/screenshots/overview.png)

</div>

CapsuleOS packages the Raspberry Pi Time Machine recipe from [Sascha Eggenberger](https://saschaeggi.medium.com/use-a-raspberry-pi-4-for-time-machine-works-with-big-sur-1e66a9650789) into one container:

- A file share named `backups`, set up for Time Machine
- Network discovery that advertises the machine as `TimeCapsule8,119`, so Finder treats it like a Time Capsule
- A dedicated backup user, `timemachine` by default
- A small web UI on port `8080`

> **Status:** the container starts and the web UI works. Time Machine backups from a real Mac have **not** been tested yet. A prebuilt image is **not** published yet, so deploy by building from this repository.

## Features

- **Looks like a Time Capsule.** Macs on the same network can discover it in Finder and pick it as a Time Machine disk.
- **Overview.** Live disk ring, used / free / total space, filesystem, and whether file sharing, the network name, and Mac discovery are running. When a drive is attached, the last backup time shows at the bottom of Disk space.
- **Devices.** Macs currently connected to the share, plus recent connects and disconnects, updated live.
- **Backups.** The backups stored on the volume, with type, size, and modified time.
- **Setup.** One button prepares the `backups` share. Safe to run more than once.
- **Connect a Mac.** A button on the Overview tab opens the server address, share name, username, and password hint.
- **No-drive warning.** If no backup drive is attached, setup can still finish, and the UI says backups will not work until a drive is attached.
- **Phone layout.** The same tabs fit on a narrow screen.

<p align="center">
  <img src="docs/screenshots/overview-mobile.png" alt="CapsuleOS on a phone" width="280">
</p>

## Screenshots

| Devices | Backups |
| --- | --- |
| ![Devices tab](docs/screenshots/devices.png) | ![Backups tab](docs/screenshots/backups.png) |

| Setup | Connect a Mac |
| --- | --- |
| ![Setup tab](docs/screenshots/setup.png) | ![Connect a Mac dialog](docs/screenshots/connect-a-mac.png) |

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

2. Edit `.env` and set a real password.

```bash
TM_PASSWORD=change-this-password
TM_USER=timemachine
WEB_PORT=8080
AVAHI_HOSTNAME=
TZ=America/Los_Angeles
```

`AVAHI_HOSTNAME` is the name shown in Finder. Leave it empty to use the host's hostname.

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

5. Open the web UI at `http://<host-ip>:8080`.

6. Open the **Setup** tab and click **Set up volume**.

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

4. Under **Environment variables**, add `TM_PASSWORD`. Optionally add `TM_USER`, `WEB_PORT`, `AVAHI_HOSTNAME`, and `TZ`.

5. If backups should live on a real drive, replace the named volume with a bind mount, the same way as in the Compose steps.

6. Deploy the stack, then open `http://<host-ip>:8080` and run **Set up volume**.

## Connect a Mac

1. On the Overview tab, click **Connect a Mac**.
2. Note the server address, the share `backups`, and the username `timemachine`.
3. The password is whatever you set for `TM_PASSWORD`.
4. On the Mac, open **Finder**, choose **Go**, then **Connect to Server**, and enter the server address. Or open **Time Machine** settings and pick the disk once it shows up as a Time Capsule.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `TM_PASSWORD` | none (required) | Password for the backup user |
| `TM_USER` | `timemachine` | Backup user name |
| `WEB_PORT` | `8080` | Web UI port |
| `AVAHI_HOSTNAME` | host's hostname | Name shown in Finder, published as `<name>.local` |
| `TZ` | `UTC` in the Portainer stack, `America/Los_Angeles` in Compose | Time zone used for times in the UI |
| `TM_CHOWN` | enabled | Set to `false` to skip changing ownership of `/mnt/timemachine` on start |

## Storage notes

- The only volume CapsuleOS needs is the backup storage mounted at `/mnt/timemachine`. The container itself does not need a volume.
- If nothing is attached, Docker creates an anonymous volume. CapsuleOS treats that as **no drive attached** and shows the warning. Setup can still finish.
- Named volumes are owned by root when created. On start, the entrypoint gives `/mnt/timemachine` to the backup user unless `TM_CHOWN=false`.
- ext4, or another Linux filesystem that supports extended attributes, works well for Time Machine.

## Web UI has no login

Anyone who can reach port `8080` can open the dashboard. Keep it on your local network.

## Project layout

```
Dockerfile                 Debian, Samba, Avahi, and Deno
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
- Settings page for the password and a backup size limit
- Per-backup tracking while a backup is running
- Multi-architecture images published to GitHub Container Registry

## License

Not chosen yet.
