'use client';

import { memo, type ReactNode } from 'react';
import { FileDiff, Pencil } from 'lucide-react';
import {
  providerNames,
  type AgentMessage,
  type AgentProvider,
  type Hub,
} from '@/lib/hub';
import { serviceChatBlock, serviceChatCommand } from '@/lib/service-chat.mjs';
import { serviceCustomizationBlock } from '@/lib/service-customization.mjs';
import { harnessReport } from '@/lib/chat-harness.mjs';
import type { WorkspaceFileReference } from '@/lib/workspace-files';
import { useLanguage } from './language';
import { CopyButton } from './hub-ui';
import { ChatMarkdown } from './chat-markdown';
import { ServiceCommandTag } from './service-chat';
import { SentAttachments } from './chat-attachments';
import { ChatToolOutput } from './chat-tool-output';

export type MessageEdit = {
  message: AgentMessage;
  text: string;
  offset: number;
};

export const ChatRow = memo(function ChatRow({
  message: m,
  id,
  provider,
  api,
  root,
  canEdit,
  onEdit,
  changed,
  onOpenChanges,
  onOpenFile,
  cards,
}: {
  message: AgentMessage;
  id: string;
  provider: AgentProvider;
  api: Hub['api'];
  root?: string;
  canEdit: boolean;
  onEdit: (edit: MessageEdit) => void;
  changed?: boolean;
  onOpenChanges: (turn: string) => void;
  onOpenFile: (file: WorkspaceFileReference) => void;
  cards: ReactNode;
}) {
  const { t, locale } = useLanguage();
  const content = m.harnessOutput
    ? (harnessReport(m.content)?.text ?? m.content)
    : m.content;
  const text = m.serviceCustomizationOutput
    ? (serviceCustomizationBlock(content)?.text ??
      serviceChatBlock(content)?.text ??
      content)
    : m.serviceOutput
      ? (serviceChatBlock(content)?.text ?? content)
      : content;
  const canCopy = m.role === 'user' || m.role === 'assistant';
  const copyText =
    m.role === 'user' && m.command
      ? text
        ? `${m.command} ${text}`
        : m.command
      : text;
  return (
    <article
      key={m.id}
      data-chat-position={m.position}
      className={`chat-message ${m.role}`}
    >
      {m.role === 'tool' ? (
        <ChatToolOutput id={id} message={m} api={api} />
      ) : (
        <>
          <div className="message-author">
            {m.role === 'user'
              ? t('You')
              : m.role === 'system'
                ? t('System')
                : providerNames[provider]}
            <time>
              {new Date(m.createdAt).toLocaleTimeString(locale, {
                hour: '2-digit',
                minute: '2-digit',
              })}
            </time>
          </div>
          {m.role === 'user' && m.command === serviceChatCommand && (
            <div className="message-command">
              <ServiceCommandTag />
            </div>
          )}
          {text && (
            <ChatMarkdown
              text={text}
              mentions={m.mentions}
              root={root}
              onOpenFile={onOpenFile}
            />
          )}
          {!!m.attachments?.length && (
            <SentAttachments sessionId={id} files={m.attachments} />
          )}
          {!!m.serviceFieldLabels?.length && (
            <p className="hub-note">
              {t('Shared service fields') +
                ' · ' +
                m.serviceFieldLabels.join(', ')}
            </p>
          )}
          {m.role === 'user' && changed && (
            <button
              type="button"
              className="text-button chat-turn-changes"
              onClick={() => onOpenChanges(m.id)}
            >
              <FileDiff size={14} />
              {' ' + t('Changes from this request')}
            </button>
          )}
          {cards}
          {((canCopy && copyText) || (canEdit && m.role === 'user')) && (
            <div className="message-actions">
              {canCopy && copyText && <CopyButton value={copyText} />}
              {canEdit && m.role === 'user' && (
                <button
                  type="button"
                  className="icon-button"
                  aria-label={t('Edit message')}
                  title={t('Edit message')}
                  onClick={() => {
                    onEdit({
                      message: m,
                      text: copyText,
                      offset: copyText.length - text.length,
                    });
                  }}
                >
                  <Pencil size={15} />
                </button>
              )}
            </div>
          )}
        </>
      )}
    </article>
  );
});
