'use client';

import { ServicePageSummary } from './service-page-fields';

import { useLanguage } from '@/components/language';

import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Boxes,
  Check,
  LoaderCircle,
  MessageSquare,
  Settings2,
  X,
} from 'lucide-react';
import {
  providerNames,
  type AgentCommand,
  type AgentProvider,
  type Hub,
  type ServiceConversationBatch,
} from '@/lib/hub';
import { serviceChatCommand } from '@/lib/service-chat.mjs';
import type { Server } from '@/lib/domain';
import { ErrorText } from './hub-ui';
import { AgentIcon } from './agent-icon';
import { ServiceDashboard } from './service-customization';
import { ServiceInputFieldPreview } from './service-input-fields';
import { serviceSourceLabel, serviceSourceNames } from './service-form';

export function ServiceCommandTag({ onRemove }: { onRemove?: () => void }) {
  const { t } = useLanguage();
  return (
    <span className="chat-command-token">
      <Boxes size={13} aria-hidden />
      <code>{serviceChatCommand}</code>
      <span className="composer-command-source">MayPlane</span>
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label={(t('Remove command') + ' ') + serviceChatCommand}
        >
          <X size={13} aria-hidden />
        </button>
      )}
    </span>
  );
}

export type ChatCommand = AgentCommand & { source: 'mayplane' | AgentProvider };

export const chatCommands: ChatCommand[] = [
  {
    name: serviceChatCommand,
    title: 'Manage service cards',
    description: 'Create and edit service cards in chat.',
    source: 'mayplane',
  },
];

export function ChatCommandPicker({
  id,
  available,
  options,
  active,
  onSelect,
  loading,
  error,
}: {
  id: string;
  available: boolean;
  options: ChatCommand[];
  active: number;
  onSelect: (option: ChatCommand) => void;
  loading: boolean;
  error: string;
}) {
  const { t } = useLanguage();
  const selected = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest' });
  }, [active, options.length]);

  // The composer owns keyboard focus and points to this styled option.
  /* oxlint-disable jsx-a11y/prefer-tag-over-role */
  return (
    <div
      className="composer-command-picker"
      id={id}
      role="listbox"
      aria-label={t('Chat commands')}
    >
      {options.map((option, index) => {
        const { name, title, description, source, hint, kind } = option;
        const internal = source === 'mayplane';
        return (
          <button
            key={name}
            id={`${id}-${index}`}
            ref={active === index ? selected : undefined}
            type="button"
            className={`composer-command-option${internal ? ' mayplane-command' : ''}`}
            role="option"
            aria-selected={active === index}
            tabIndex={-1}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onSelect(option)}
          >
            {internal ? <Boxes size={17} aria-hidden /> : <AgentIcon provider={source} size={17} />}
            <span>
              <strong><code>{name}</code> {title}</strong>
              <small>{internal && !available ? t('MayPlane Server Requirements') : description || hint}</small>
            </span>
            <span className="composer-command-source">
              {internal ? 'MayPlane' : kind === 'skill' ? 'Skill' : providerNames[source]}
            </span>
            {active === index && <kbd aria-hidden>Tab</kbd>}
          </button>
        );
      })}
      {(loading || error || !options.length) && (
        <div className="composer-command-status" role="status">
          {loading ? t('Loading agent commands…') : error || t('No teams found.')}
        </div>
      )}
    </div>
  );
  /* oxlint-enable jsx-a11y/prefer-tag-over-role */
}

export function ServiceChatBatch({
  batch,
  hub,
  machines,
  sessionId,
  disabled,
  onRefresh,
  onOpen,
  onRefine,
  onCustomize,
}: {
  batch: ServiceConversationBatch;
  hub: Hub;
  machines: Server[];
  sessionId: string;
  disabled: boolean;
  onRefresh: () => Promise<void>;
  onOpen: (id: string) => void;
  onRefine: () => void;
  onCustomize: (id: string) => void;
}) {
  const { t } = useLanguage();
  const [excluded, setExcluded] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const pending = batch.cards.filter((card) => !card.result);
  const selected = pending.filter((card) => !excluded.includes(card.id));
  const canSave = pending.length > 0 && !batch.replaced;
  async function save() {
    if (!selected.length || saving || disabled || !canSave) return;
    setSaving(true);
    setError('');
    try {
      await hub.api(
        '/hub/sessions/' + sessionId + '/service-drafts/' + batch.id + '/save',
        'POST',
        {
          ids: selected.map((card) => card.id),
        },
      );
      await Promise.all([onRefresh(), hub.refresh()]);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="chat-service-batch" aria-label={t('Service drafts')}>
      <div className="chat-service-batch-heading">
        <Boxes size={17} />
        <strong>
          {batch.cards.length ? t('Service cards') : t('Processing of services')}
        </strong>
        {!!batch.cards.length && <span>{batch.cards.length}</span>}
      </div>
      {batch.replaced && (
        <p className="hub-note">{t('The agent suggested new cards in a later response.')}</p>
      )}
      {batch.warnings.map((warning) => (
        <p className="hub-note" key={warning}>
          {warning}
        </p>
      ))}
      {batch.cards.map(({ id, fields, edit, result }) => {
        const machine = machines.find((item) => item.id === fields.machineId);
        const project = hub.data.projects.find(
          (item) => item.id === fields.projectId,
        );
        const sources =
          fields.source.type === 'manual'
            ? []
            : [fields.source, ...(fields.additionalSources || [])];
        const canCustomize =
          result &&
          hub.data.capabilities?.serviceWorkspace &&
          hub.data.services.some((service) => service.id === result.serviceId);
        return (
          <div className="chat-service-card" key={id}>
            <div className="chat-service-card-heading">
              {canSave && !result ? (
                <label>
                  <input
                    type="checkbox"
                    checked={!excluded.includes(id)}
                    disabled={saving || disabled}
                    onChange={(event) =>
                      setExcluded((items) =>
                        event.target.checked
                          ? items.filter((item) => item !== id)
                          : [...items, id],
                      )
                    }
                  />
                  <strong>{fields.name}</strong>
                </label>
              ) : (
                <strong>{fields.name}</strong>
              )}
              {edit && !result && <span>{t('Update service card')}</span>}
              {result && (
                <div className="chat-service-actions">
                  {canCustomize && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={disabled}
                      onClick={() => onCustomize(result.serviceId)}
                    >
                      <Settings2 size={13} />{' ' + t('Edit card in chat')}</button>
                  )}
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => onOpen(result.serviceId)}
                  >
                    <Check size={13} />{' '}
                    {result.existing && !result.updated ? t('Already in service') : t('Open the service')}{' '}
                    <ArrowUpRight size={12} />
                  </button>
                </div>
              )}
            </div>
            {fields.description && <p>{fields.description}</p>}
            <div className="chat-service-card-meta">
              <span>{t('Machine')} · {machine?.name || '—'}</span>
              <span>{project?.name || t('No project')}</span>
              {fields.environment && <span>{fields.environment}</span>}
              {fields.directory && <code>{fields.directory}</code>}
              {fields.healthUrl && <code>{t('HTTP check')} · {fields.healthUrl}</code>}
              {fields.page && <ServicePageSummary page={fields.page} />}
              {edit?.pageChanged && fields.page === null && <ServicePageSummary page={null} />}
              {!sources.length && <span>{t('Manual')}</span>}
            </div>
            {!!sources.length && (
              <ul className="chat-service-sources">
                {sources.map((source) => (
                  <li key={JSON.stringify(source)}>
                    <span>{t(serviceSourceNames[source.type])}</span>{' '}
                    <code>{serviceSourceLabel(source)}</code>
                  </li>
                ))}
              </ul>
            )}
            {(fields.repo || fields.url || fields.notes) && (
              <details className="chat-service-more">
                <summary>{t('Notes and references')}</summary>
                {fields.repo && (
                  <a href={fields.repo} target="_blank" rel="noreferrer">{t('Repository') + ' '}<ArrowUpRight size={11} />
                  </a>
                )}
                {fields.url && (
                  <a href={fields.url} target="_blank" rel="noreferrer">{t('Application') + ' '}<ArrowUpRight size={11} />
                  </a>
                )}
                {fields.notes && <p>{fields.notes}</p>}
              </details>
            )}
            {edit?.clearCustomization && (
              <p className="hub-note">{t('The standard design will be restored.')}</p>
            )}
            {fields.customization && edit?.configurationChanged !== false && (
              <ServiceDashboard
                configuration={fields.customization}
                subject={fields}
                preview
              />
            )}
            {!!fields.inputFields?.length && <ServiceInputFieldPreview fields={fields.inputFields} />}
          </div>
        );
      })}
      <ErrorText error={error} />
      {!batch.replaced && (canSave || !!batch.warnings.length) && (
        <div className="chat-service-actions">
          <button
            type="button"
            className="hub-button"
            disabled={saving || disabled}
            onClick={onRefine}
          >
            <MessageSquare size={14} />{' ' + t('Discuss in chat')}</button>
          {canSave && (
            <button
              type="button"
              className="hub-button primary"
              disabled={saving || disabled || !selected.length}
              onClick={() => void save()}
            >
              {saving ? (
                <LoaderCircle size={14} className="spin" />
              ) : (
                <Check size={14} />
              )}{t(selected.every((card) => card.edit) ? 'Save changes' : 'Save your choice')}</button>
          )}
        </div>
      )}
    </section>
  );
}
