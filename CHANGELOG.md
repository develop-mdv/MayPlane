# Changelog

## 0.3.0

- Connect ChatGPT and other compatible MCP clients to your own MayPlane installation. Choose specific machines, permissions and expiry, then sign in through OAuth with PKCE. Use direct HTTPS, local stdio or the new hosted Relay.
- **MayPlane Relay is free and opt-in.** In Settings → MCP, enable the tunnel to get an individual URL without opening inbound ports, buying a domain or creating a MayPlane cloud account. The hosted route requires OAuth. Disabling it retires the URL and revokes its grants.
- Inspect machine and service cards, check project context and delegate tasks to Codex, Claude Code or OpenCode. Follow each delegated task in its project chat. Review agent actions and external requests in Approvals. SSH commands and delegated tasks require owner approval.
- Open service pages through MayPlane, manage service cards from chats and use existing SSH machines with private service pages.
- Preserve the chosen update channel when reading Linux distribution metadata. The settings screen now shows the installed package version.

**Privacy:** The hosted Relay terminates TLS and can see OAuth credentials and MCP traffic. It forwards only the MCP and OAuth routes. Your browser must be able to open your own panel to sign in and approve access. For sensitive deployments use direct HTTPS or run a private Relay. The hosted service has capacity and request limits.

[Connect MCP](https://github.com/develop-mdv/MayPlane/blob/v0.3.0/docs/mcp.md) · [Relay and privacy](https://github.com/develop-mdv/MayPlane/blob/v0.3.0/docs/mcp-tunnel.md) · [Install or update](https://github.com/develop-mdv/MayPlane/blob/v0.3.0/docs/self-hosting.md) · [Compare with v0.2.2](https://github.com/develop-mdv/MayPlane/compare/v0.2.2...v0.3.0)

## 0.2.2

- Install on Ubuntu or Debian with one command. The installer defaults to the latest stable GitHub release. Pass `--version v0.2.0` to pin a tag or `--version main` to try the development branch.
- Choose native agent modes from the chat, including Codex Default and Plan, Claude Code permission modes, and OpenCode primary agents. Review requested actions and respond with the decisions offered by each agent.
- Edit a previous prompt and continue in a new chat. Project chat navigation takes up less space on desktop and mobile.
- Add notes to machines, reorder them, and install agent CLI updates from the machine card.
- Add editable text and secret fields to service cards. Choose which service fields to share with an agent.
- See a refreshed README, an in-browser demo, and updated guides and screenshots. The browser tab now shows the MayPlane icon.

[Compare with v0.2.0](https://github.com/develop-mdv/MayPlane/compare/v0.2.0...v0.2.2)

## 0.2.1

- Register the MayPlane icon for browser tabs.
- Clarify one-command installation, running from a checkout, and development setup.
- Document updates for system installations and source checkouts in English and Russian.

## 0.2.0

First public release of MayPlane as a self-hosted, single-owner workspace.

- Monitor SSH servers and paired computers with CPU, RAM, disk, and network metrics.
- Discover Docker, Docker Compose, and systemd services. View health checks and recent logs.
- Use Codex, OpenCode, and Claude Code in project chats with model selection, workspace files, Git diffs, and approval prompts.
- Use the responsive interface in English or Russian. English is the default.
- Install on Ubuntu or Debian with systemd and optional managed HTTPS, or run from source with Node.js 24 LTS.
- Published under MIT with installation docs and sample-data demos.
