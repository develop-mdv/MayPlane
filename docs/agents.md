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

In **Servers → Agents on this machine**, **Check for updates** compares the CLI version reported by the selected machine with its latest published release. OpenCode 1 and 2 are checked on their own release lines. **Update** runs the provider’s updater or installer on that machine. On Linux and macOS, Claude Code follows the configured release channel. Before installing or updating, stop active MayPlane chats for that agent on that machine. Chats using other agents or machines can keep running.

## Action approvals

Open the shield in the composer to choose the **Agent mode** advertised by the running CLI. Codex offers **Default** and **Plan**. Claude Code exposes its permission modes, which can include **Plan**, **Accept edits**, and its own **Auto** mode. OpenCode exposes its configured primary agents, such as **Build** and **Plan**. The picker sends the native mode setting between turns. Available choices depend on the CLI version, model, and configuration.

Use the shield in the composer to choose **Ask first** or **Auto-approve** for the current chat. In **Ask first**, review the requested command, file changes, or access and select one of the decisions offered by your agent. Codex can offer a session grant. OpenCode and Claude Code can offer an ongoing rule, which MayPlane asks you to confirm explicitly. Which actions require approval depends on the agent’s permission policy and the selected workspace access.

MayPlane’s **Auto-approve** accepts supported one-time tool requests that reach the panel. SSH actions, sign-ins, agent questions, and requests that are already open still need your response.

## Editing a message

Use the pencil on a sent message, revise the text, and open the edited draft. MayPlane creates a chat with the same agent, account, model, and working folder. The agent gets up to 48,000 characters of recent conversation text preceding that message when you send a new text request. Attachments from the edited message are carried into the draft. Earlier attachments, tool output, and values shared from service fields stay in the original chat. The new chat uses the current files in the working folder.

For a first investigation, open a service, look at its recent logs, and start a chat in its linked project's working folder. A sample prompt is “Summarize why the demo API returned 503 and suggest a check I can run before restarting anything.” Review commands and permissions before granting access.

See the [walkthrough](demo.md) for the service-to-chat workflow and [the Russian workspace guide](workspace-guide.ru.md#аккаунты-и-разрешения) for account profiles and permission details.
