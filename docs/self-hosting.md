# Self-host MayPlane

English · [Русский](self-hosting.ru.md)

MayPlane runs as a single-owner panel. The system installer targets Ubuntu and Debian with systemd on amd64 and arm64. For a local checkout with Node.js 24 LTS, follow the [README](../README.md#run-from-a-checkout).

## Install from main in one command

Run this on an Ubuntu or Debian computer or VPS. The command downloads the installer, which fetches the current upstream `main` branch:

```sh
( installer=$(mktemp) && trap 'rm -f -- "$installer"' EXIT && curl -fsSL https://raw.githubusercontent.com/develop-mdv/MayPlane/main/scripts/install.sh -o "$installer" && sudo bash "$installer" )
```

## Install a release

```sh
git clone --branch v0.2.1 --depth 1 https://github.com/develop-mdv/MayPlane.git
cd MayPlane
bash scripts/install.sh --help
bash scripts/install.sh --mode local --plan
sudo bash scripts/install.sh
```

The installer builds the committed revision you checked out. It installs a Node.js 24 runtime and creates the `mayplane.service` systemd service. Save the owner username and generated password printed on first install. Change them under **Settings → Panel access**. The installer also registers a loopback SSH connection for the panel host.

| Mode | Browser URL | Requirements |
| --- | --- | --- |
| Local | `http://127.0.0.1:8788` | On a remote VPS, open the panel through an SSH tunnel. |
| Public IP | `https://<public-ip>` | A globally reachable IPv4 or IPv6 address and free, externally reachable TCP ports 80 and 443. |
| Domain | `https://panel.example.com` | Public A and/or AAAA records pointing to the server and free, externally reachable TCP ports 80 and 443. |

The network modes install Caddy as `mayplane-proxy.service`. It obtains and renews a publicly trusted certificate. The panel and frontend processes remain on loopback. If you already have a web server on ports 80 and 443, use local mode with your existing proxy.

For local mode on a VPS, forward the port from your workstation using its SSH client. Replace the example hostname and username:

```sh
ssh -N -L 8788:127.0.0.1:8788 admin@panel.example.com
```

## Connect another machine

- In **Servers**, add a Linux server over SSH. Use an account with the access needed for the projects you manage.
- For a computer behind NAT, open **Servers → Connect a computer**. Select Windows, macOS, or Linux and run its pairing command on that computer. The one-time pairing code expires after five minutes. HTTPS panels accept outbound WSS connections. For a local panel and a computer on the same LAN, use the generated TLS pairing endpoint on port 8790.
- Create a **Project** from an existing working directory. Use **Services** to link an existing container, Docker Compose service, or systemd unit. See the [agent guide](agents.md) for running agents in a project.

## Updates and diagnostics

Read the [release notes](https://github.com/develop-mdv/MayPlane/releases) before updating. The system installer's update command tracks the current upstream `main` branch. It snapshots the database, retains the encryption key and account, and restarts the running services. Schedule the update around active chats and terminals.

```sh
sudo bash /opt/mayplane/panel/current/scripts/install.sh --update
systemctl status mayplane
sudo journalctl -u mayplane -u mayplane-proxy -n 80
```

### Update a checkout

Stop the running panel and [back up its data and configuration](#data-backup-and-recovery). In the same checkout, fetch the tags, switch to the desired version, and rebuild. This example uses the current release:

```sh
git fetch --tags origin
git switch --detach v0.2.1
npm ci --include=dev
npm run build
npm start
```

If you track `main`, use `git pull --ff-only` from that branch in place of the fetch and switch. Reuse the existing `.env.runner` and data directory. In the upstream repository, the production deployment runs after successful checks on `main`.

## Data, backup, and recovery

System installs normally keep the database in `/var/lib/mayplane` and the encryption key and runtime configuration in `/etc/mayplane/mayplane.env`. For a source install the defaults are `.runner-data/` and `.env.runner`. Use the directory listed by `MAYPLANE_DATA_DIR` if yours was customized.

Back up the active SQLite database using SQLite's backup API, or stop MayPlane and copy the database together with any WAL and SHM files. Back up the configuration separately with restrictive permissions. Restoring encrypted data requires the original encryption key. Back up project files on their own machines separately.

For a source install, `npm run auth:reset` generates new owner credentials and invalidates browser sessions. On a system install, run setup as the service user with the active configuration. This example uses the standard `mayplane` user:

```sh
cd /opt/mayplane/panel/current
sudo -u mayplane env MAYPLANE_ENV_FILE=/etc/mayplane/mayplane.env \
  /opt/mayplane/panel/node/bin/node runner/setup.mjs --reset
```

## Use your own reverse proxy

Install in local mode. Configure the loopback proxy to forward requests and WebSockets to `127.0.0.1:8788` and set a trusted `X-Forwarded-Proto: https` and client address. Set these values in `/etc/mayplane/mayplane.env` and restart the panel:

```dotenv
MAYPLANE_PUBLIC_URL=https://panel.example.com
MAYPLANE_TRUST_PROXY=true
MAYPLANE_TLS_MANAGED=false
```

The URL must match the browser origin. Preserve authorization and WebSocket upgrade handling for `/api/connector`, and allow the connector to download `/api/connector/install.sh` or `/api/connector/install.ps1`. Serve HTTPS with a trusted certificate and arrange renewal in your proxy. The [full operations guide in Russian](self-hosting.ru.md) covers certificate checks, Caddy route snippets, backup paths, and upstream deployment.
