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

### Install on a server

The installer supports **Ubuntu and Debian with systemd** on **amd64 and arm64**. It sets up a system service and can configure HTTPS with Caddy.

Install from the current `main` branch in one command:

```sh
( installer=$(mktemp) && trap 'rm -f -- "$installer"' EXIT && curl -fsSL https://raw.githubusercontent.com/develop-mdv/MayPlane/main/scripts/install.sh -o "$installer" && sudo bash "$installer" )
```

Choose local-only access, HTTPS by public IP, or HTTPS by hostname. See the [self-hosting guide](docs/self-hosting.md) for ports, upgrades, backups, and access recovery.

For a pinned release, see [Install a release](docs/self-hosting.md#install-a-release).

### Run on your computer

Install **Node.js 24 LTS** and Git, then run:

```sh
git clone --branch v0.2.0 --depth 1 https://github.com/develop-mdv/MayPlane.git
cd MayPlane
npm ci --include=dev
npm run runner:setup
npm run build
npm start
```

Open [http://127.0.0.1:8788](http://127.0.0.1:8788) and sign in with the credentials printed by setup. Add a machine from **Servers**, or start with the computer running the panel. Make that machine's working folder a project from **Projects**. Agent accounts, models, and permissions are covered in the [agent guide](docs/agents.md).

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
