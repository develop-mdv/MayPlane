'use client';

import { memo, useEffect, useState } from 'react';
import { ChevronDown, Terminal } from 'lucide-react';
import type { AgentMessage, Hub } from '@/lib/hub';
import { useLanguage } from './language';

export const ChatToolOutput = memo(function ChatToolOutput({
  api,
  id,
  message,
}: {
  api: Hub['api'];
  id: string;
  message: AgentMessage;
}) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const [output, setOutput] = useState<{ revision: number; text: string }>();
  const [error, setError] = useState('');
  const { revision, position } = message;
  useEffect(() => {
    if (!open || output?.revision === revision) return;
    const controller = new AbortController();
    void api<{ content: string }>(
      `/hub/sessions/${id}?tool=${position}`,
      'GET',
      undefined,
      controller.signal,
    )
      .then(({ content }) => {
        if (!controller.signal.aborted) {
          setError('');
          setOutput({ revision, text: content });
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [open, api, id, position, revision, output?.revision]);
  return (
    <details
      onToggle={(ev) => {
        setOpen(ev.currentTarget.open);
        setError('');
      }}
    >
      <summary>
        <Terminal size={14} />
        {t("Agent's action")}
        <ChevronDown size={13} />
      </summary>
      {open && (
        <pre>{error ? t(error) : (output?.text ?? t('Loading output…'))}</pre>
      )}
    </details>
  );
});
