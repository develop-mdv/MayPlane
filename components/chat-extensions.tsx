'use client';

import { useLanguage } from '@/components/language';

import { RefreshCw } from 'lucide-react';
import { providerNames, type AgentExtensions, type AgentProvider } from '@/lib/hub';
import { ErrorText, Modal } from './hub-ui';

const configNames = {
  codex: '.codex/config.toml',
  opencode: 'opencode.json(c)',
  claude: '.claude/settings.json',
};

export function ChatExtensions({
  provider,
  extensions,
  busy,
  loading,
  error,
  onClose,
  onRefresh,
}: {
  provider: AgentProvider;
  extensions?: AgentExtensions | null;
  busy: boolean;
  loading: boolean;
  error: string;
  onClose: () => void;
  onRefresh: () => void;
}) {
  const { t } = useLanguage();
  const sections = [
    { title: t('Plugins'), items: extensions?.plugins },
    { title: t('Subagents'), items: extensions?.agents },
  ];
  return (
    <Modal title={t('Extensions {0}', providerNames[provider])} onClose={onClose}>
      <div className="chat-extensions">
        <p className="muted">{t('The agent downloads extensions from his profile and project settings on the chat machine') + ' '}<code>{configNames[provider]}</code>.
        </p>
        {extensions && <>
          <section>
            <h3>{t('Commands and skills')}</h3>
            <p>{extensions.commands?.length
              ? t('Available from the "/" menu - {0}', extensions.commands.length)
              : t('The agent did not report available commands.')}</p>
          </section>
          {sections.map(({ title, items }) => items?.length ? (
            <section key={title}>
              <h3>{title}</h3>
              <ul>{items.map((name) => <li key={name}><code>{name}</code></li>)}</ul>
            </section>
          ) : null)}
          {extensions.mcp && (
            <section>
              <h3>MCP</h3>
              {!extensions.mcp.length && <p>{t('The agent did not report the servers configured.')}</p>}
              {extensions.mcp.map(({ name, status, tools }) => (
                <details key={name}>
                  <summary><code>{name}</code> {status && <small>{status}</small>}</summary>
                  {tools.length ? <ul>{tools.map((tool) => <li key={tool}><code>{tool}</code></li>)}</ul>
                    : <p>{t('The server did not provide any available tools.')}</p>}
                </details>
              ))}
            </section>
          )}
          {extensions.hooks && (
            <section>
              <h3>{t('huki')}</h3>
              {extensions.hooks.length ? <ul>
                {extensions.hooks.map(({ event, source, enabled, status }, index) => (
                  <li key={`${event}:${source}:${index}`}>
                    <code>{event}</code> <small>{enabled ? status || source : t('Turned off')}</small>
                  </li>
                ))}
              </ul> : <p>{t('The agent didn\'t report a tuned hook.')}</p>}
            </section>
          )}
          {provider !== 'codex' && (
            <p className="muted">{t('The list depends on the data that the agent transmits over ACP. Tool events are visible in the chat history.')}</p>
          )}
        </>}
        <ErrorText error={error} />
        <button type="button" className="hub-button" onClick={onRefresh} disabled={busy || loading}>
          <RefreshCw size={15} /> {loading ? t('Loading…') : t('Update the list')}
        </button>
      </div>
    </Modal>
  );
}
