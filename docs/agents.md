# Agent integrations

MayPlane runs the selected CLI on the machine that owns the project or chat. The selected account, CLI version, and working folder determine which models and capabilities appear in the model picker. Each provider has its own account and usage terms.

1. Open a machine in **Servers**. Check or install the CLI you want to use.
2. Open **Settings → Agent accounts**. Connect an account or use the existing CLI login on the selected machine.
3. Create a chat from **Chats**, a project, or a service card. Choose the agent, account, model, and access mode. Use the model control in the composer to change models when the chat is idle.

| Agent | Sign-in options | How MayPlane connects |
| --- | --- | --- |
| Codex | ChatGPT device sign-in, OpenAI API key, or the machine’s Codex profile | Codex app-server |
| OpenCode | Provider OAuth or API key when offered by OpenCode, or the machine’s existing profile | Agent Client Protocol (ACP) |
| Claude Code | Anthropic API key or native Claude Code sign-in on the selected machine | Claude Code with an ACP adapter |

Native Claude sign-in stays in that machine’s operating-system user profile. Chats using the same profile share that login. OAuth credentials and API keys added to MayPlane are stored encrypted by the panel. The machine’s default account applies to new chats.

For a first investigation, open a service, look at its recent logs, and start a chat in its linked project's working folder. A sample prompt is “Summarize why the demo API returned 503 and suggest a check I can run before restarting anything.” Review commands and permissions before granting access.

See the [walkthrough](demo.md) for the service-to-chat workflow and [the Russian workspace guide](workspace-guide.ru.md#аккаунты-и-разрешения) for account profiles and permission details.
