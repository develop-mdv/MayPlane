# MayPlane

English · [Русский](README.ru.md)

**A self-hosted workspace for server monitoring, service logs, custom dashboards, and AI coding agents.** Check CPU, RAM, disk, and service health in the browser, then open a chat with Codex, OpenCode, or Claude Code in the project you’re working on.

[Quick start](#quick-start) · [Demo and screenshots](docs/demo.md) · [Releases](https://github.com/develop-mdv/MayPlane/releases) · [Contributing](CONTRIBUTING.md)

[![MayPlane showing resource usage and recent metrics on a demo server](docs/media/server-overview.webp)](docs/demo.md)

## What you can do

- **Monitor your machines.** Connect Linux servers over SSH or pair a Windows, macOS, or Linux computer with an outbound connector. See CPU, RAM, disk, and network metrics.
- **See what your applications are doing.** Discover Docker containers, Docker Compose services, and systemd units. View their status, HTTP health checks, and recent logs.
- **Investigate with an agent.** Choose Codex, OpenCode, or Claude Code and a model available on the selected machine. Open project files, review Git diffs, and approve tool calls from the chat when your agent asks.
- **Keep your workspace with you.** Open chats and service cards on desktop or mobile. Choose English or Russian in **Settings → Language**. New browsers start in English.

## Quick start

For a first install, start with the [stable release v0.2.0](docs/self-hosting.md#install-a-release).

### Install from `main` with one command

On **Ubuntu or Debian with systemd** (amd64 or arm64), run this on your computer or VPS. You only need `curl` and `sudo` to get started. The command downloads the installer, which fetches the current `main` branch and sets up the system service.

```sh
( installer=$(mktemp) && trap 'rm -f -- "$installer"' EXIT && curl -fsSL https://raw.githubusercontent.com/develop-mdv/MayPlane/main/scripts/install.sh -o "$installer" && sudo bash "$installer" )
```

For a local install, press Enter to select **Local only**, then open [http://127.0.0.1:8788](http://127.0.0.1:8788) on the same machine. On a VPS, choose HTTPS by public IP or hostname if you want browser access over the Internet. Sign in with the credentials printed by the installer. See the [self-hosting guide](docs/self-hosting.md) for ports, upgrades, backups, and access recovery.

### Run from a checkout

Install **Node.js 24 LTS** and Git. Clone the release with the first two lines, or open your existing checkout and start with `npm ci`.

```sh
git clone --branch v0.2.0 --depth 1 https://github.com/develop-mdv/MayPlane.git
cd MayPlane
npm ci --include=dev
npm run runner:setup
npm run build
npm start
```

Open [http://127.0.0.1:8788](http://127.0.0.1:8788) and sign in with the credentials printed by setup. Add a machine from **Servers**, or start with the computer running the panel. Make that machine's working folder a project from **Projects**. Agent accounts, models, and permissions are covered in the [agent guide](docs/agents.md).

### Develop with hot reload

In your checkout, run `npm ci --include=dev` and `npm run runner:setup`. Start `npm run runner` and `npm run dev -- --port 3000` in separate terminals, then open [http://127.0.0.1:3000](http://127.0.0.1:3000). See the [contribution guide](CONTRIBUTING.md#development) for tests and development data.

## Updating MayPlane

For a system install on your computer or VPS, run:

```sh
sudo bash /opt/mayplane/panel/current/scripts/install.sh --update
```

The installer updates from `main` and restarts the panel. See the [update guide](docs/self-hosting.md#updates-and-diagnostics) for backups and updates from a checkout.

## Project links

- [Installation demo and screenshot gallery](docs/demo.md)
- [Service cards and custom dashboards](docs/services.md)
- [Agent integrations](docs/agents.md)
- [Architecture and workspace model](docs/architecture.md) (Russian)
- [Report a bug or suggest a feature](https://github.com/develop-mdv/MayPlane/issues/new/choose)
- [Report a security issue privately](SECURITY.md)

MayPlane is for a single owner and uses your existing access to machines and agents. Only connect machines you administer. Treat the panel, its database, and its encryption key as sensitive.

## License

MayPlane is licensed under the [MIT License](LICENSE). See the [shadcn UI notice](app/ui-variants.LICENSE.md) for the included UI code.
