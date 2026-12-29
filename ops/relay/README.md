# Operating the public MayPlane Relay

These are operator files for the hosted service. A normal installation never runs the public server. To use it, turn on the tunnel in **Settings → MCP**. To allow only a fixed set of panels on your own Relay, follow the [private setup](../../docs/mcp-tunnel.md) instead.

The public service accepts independent, randomly generated panel credentials over WSS. There is no account directory or user-chosen routing name. Do not mix public admission and private token hashes on one service. TLS terminates at the edge, so the proxy and Relay are trusted with MCP and OAuth traffic. Do not enable request logging, debug headers, body recording or core collection. Use a dedicated hostname with no login cookies or panel fallback.

## Linux deployment

Use a dedicated host or an isolated systemd service behind Caddy. These units target a merged-/usr Debian or Ubuntu host with Node.js 24 and a Caddy account named `mayplane-proxy`. Inspect the checkout and install dependencies with `npm ci` as a build user. Stage only reviewed files from a trusted checkout. The staging script copies the Node executable, the two Relay modules and the installed `ws` package to a new root directory. It never reads the panel database or credentials.

1. Run `sudo bash ops/relay/stage.sh /absolute/path/to/node`. Record the previous target of `/opt/mayplane-relay/current` before updating.
2. Install both units in `/etc/systemd/system/`. Create a root-owned, mode 0600 `/etc/mayplane-relay.env` with these settings, replacing the example origins.

   ```dotenv
   MAYPLANE_MCP_RELAY_URL=https://relay.example.com
   MAYPLANE_MCP_RELAY_PUBLIC=true
   MAYPLANE_MCP_RELAY_TRUST_PROXY=true
   MAYPLANE_MCP_RELAY_BLOCKED_ORIGIN=https://operator-panel.example.com
   ```

3. On any co-located operator panel, set `MAYPLANE_MCP_RELAY_DISABLED=true` in its own systemd service environment to forbid outbound tunnels. This does not disable direct, authenticated MCP. The blocked origin in the previous step also prevents Relay consent pages from linking to that host.
4. Run `sudo systemctl daemon-reload`, `sudo systemctl enable --now mayplane-relay.socket` and `sudo systemctl restart mayplane-relay.service`. Only the Caddy account and root should be able to access the Unix socket. The service uses a dynamic UID, a separate filesystem root, a private network namespace and a syscall filter blocking outbound connections. Check the actual isolation on the host before exposing it.
5. Update the hostname in [relay.caddy](relay.caddy) and add it as a separate top-level Caddy site. Its upstream is exclusively the socket. Always overwrite the client address header at the trusted edge. On the managed MayPlane proxy, place the snippet in `/etc/mayplane/service-pages.d/` and use `sudo bash /opt/mayplane/panel/current/scripts/install.sh --apply-proxy`. This validates and activates the proxy configuration and can interrupt existing WebSocket connections.
6. Verify HTTPS `GET /healthz` returns 200 with `{"ok":true}`, and both `/api/hub/mcp` and `/mcp` without a route return 404. Run `node --test tests/mcp-hosted.test.mjs tests/mcp-public-relay.test.mjs` for local tests. To test the official public deployment from outside, run `MAYPLANE_TEST_HOSTED_RELAY=true node --test tests/mcp-hosted.test.mjs`. The latter sends synthetic data from a disposable panel. It never grants access to the installed panel.

## Maintenance

Keep a single Relay process per address. Each request and socket must live on the same process. Restarting it drops active routes until panels reconnect. Updating a MayPlane panel does not replace the independently staged Relay runtime. Restage and restart it after reviewing changes to the protocol, Node.js or `ws`. To roll back, switch the `current` symlink to the previous isolated release and restart the service. To suspend admission, stop **both** the socket and service and remove the public virtual host. Never redirect a retired address to the operator panel.

Monitor TLS expiry, health, resource pressure, restart counts and aggregated 429/5xx rates. Never attach credentials, private route URLs or request contents to telemetry. For a suspected compromise, disable the affected tunnel, revoke its MCP connections on the owner panel, and issue new connections only after the incident is resolved.
