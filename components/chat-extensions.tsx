'use client';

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
  const sections = [
    { title: 'Плагины', items: extensions?.plugins },
    { title: 'Субагенты', items: extensions?.agents },
  ];
  return (
    <Modal title={`Расширения ${providerNames[provider]}`} onClose={onClose}>
      <div className="chat-extensions">
        <p className="muted">
          Агент загружает расширения из своего профиля и настроек проекта
          на машине чата. Файл проекта <code>{configNames[provider]}</code>.
        </p>
        {extensions && <>
          <section>
            <h3>Команды и skills</h3>
            <p>{extensions.commands?.length
              ? `Доступно в меню «/» — ${extensions.commands.length}`
              : 'Агент не сообщил доступные команды.'}</p>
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
              {!extensions.mcp.length && <p>Агент не сообщил о настроенных серверах.</p>}
              {extensions.mcp.map(({ name, status, tools }) => (
                <details key={name}>
                  <summary><code>{name}</code> {status && <small>{status}</small>}</summary>
                  {tools.length ? <ul>{tools.map((tool) => <li key={tool}><code>{tool}</code></li>)}</ul>
                    : <p>Сервер не сообщил доступные инструменты.</p>}
                </details>
              ))}
            </section>
          )}
          {extensions.hooks && (
            <section>
              <h3>Хуки</h3>
              {extensions.hooks.length ? <ul>
                {extensions.hooks.map(({ event, source, enabled, status }, index) => (
                  <li key={`${event}:${source}:${index}`}>
                    <code>{event}</code> <small>{enabled ? status || source : 'Выключен'}</small>
                  </li>
                ))}
              </ul> : <p>Агент не сообщил о настроенных хуках.</p>}
            </section>
          )}
          {provider !== 'codex' && (
            <p className="muted">Список зависит от данных, которые агент передаёт по ACP. События инструментов видны в истории чата.</p>
          )}
        </>}
        <ErrorText error={error} />
        <button type="button" className="hub-button" onClick={onRefresh} disabled={busy || loading}>
          <RefreshCw size={15} /> {loading ? 'Загружаем…' : 'Обновить список'}
        </button>
      </div>
    </Modal>
  );
}
