# MayPlane

English · [Русский](README.ru.md)

[![CI](https://github.com/develop-mdv/MayPlane/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/develop-mdv/MayPlane/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/develop-mdv/MayPlane)](https://github.com/develop-mdv/MayPlane/releases/latest)
[![MIT license](https://img.shields.io/badge/license-MIT-5c9674)](LICENSE)

**MayPlane is a self-hosted workspace for developing and running software.** Work with Codex, Claude Code, or OpenCode in your projects, inspect files and Git changes, and keep service dashboards, logs, and machine metrics in the same workspace.

[Website](https://mayplane.com/) · [Interactive demo](https://mayplane.com/demo/#sandbox) · [Quick start](#quick-start) · [Video and screenshots](docs/demo.md) · [Releases](https://github.com/develop-mdv/MayPlane/releases) · [Contributing](CONTRIBUTING.md)

[![MayPlane workspace with a Codex project chat, a custom Checkout API dashboard, and live server metrics](docs/media/workspace-overview.webp)](docs/demo.md)

## What you can do

- **Connect an external agent.** In **Settings → MCP**, choose machines, access rules and an expiry. Review requests and running chats in **Approvals**. [MCP guide](docs/mcp.md) (Russian).
- **Reach a private panel from a cloud MCP client.** Enable [MayPlane Relay](docs/mcp-tunnel.md) in **Settings → MCP**, copy your own tunnel URL and sign in with OAuth. Relay is free, optional and off by default. It requires no cloud account or inbound ports. TLS terminates at the relay, so its operator can see MCP traffic and OAuth tokens. Your browser still needs access to your panel to authorize a client.
- **Code with an agent.** Run Codex, OpenCode, or Claude Code in a project folder. Review Git diffs and tool requests, and revise a prompt to continue in a new chat.
- **Monitor your machines.** Connect Linux servers over SSH or pair a Windows, macOS, or Linux computer with an outbound connector. See CPU, RAM, disk, and network metrics.
- **See what your applications are doing.** Discover Docker containers, Docker Compose services, and systemd units. View their status, HTTP health checks, and recent logs. Build a custom dashboard with metrics and a runbook.
- **Keep your workspace with you.** Open chats and service cards on desktop or mobile. Choose English or Russian in **Settings → Language**. New browsers start in English.

## Quick start

On **Ubuntu or Debian with systemd** (amd64 or arm64), run this command on your computer or VPS. You'll need `curl` and `sudo`. The installer sets up the latest stable release as a system service.

```sh
( installer=$(mktemp) && trap 'rm -f -- "$installer"' EXIT && curl -fsSL https://raw.githubusercontent.com/develop-mdv/MayPlane/main/scripts/install.sh -o "$installer" && sudo bash "$installer" )
```

For a local install, press Enter to select **Local only**, then open [http://127.0.0.1:8788](http://127.0.0.1:8788) on the same machine. On a VPS, choose HTTPS by public IP or hostname if you want browser access over the Internet. Sign in with the credentials printed by the installer.

[Choose a version](docs/self-hosting.md#choose-a-version) · [Update an installation](docs/self-hosting.md#updates-and-diagnostics) · [Run from a checkout](docs/self-hosting.md#run-from-a-checkout) · [Develop with hot reload](CONTRIBUTING.md#development)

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
