'use client';

import { useLanguage } from '@/components/language';

/* eslint-disable next/no-img-element -- Draft URLs are browser-local and sent images require the owner's session cookie. */
import { useCallback } from 'react';
import { File, X } from 'lucide-react';
import type { ChatAttachment } from '@/lib/hub';
import { formatBytes } from '@/lib/machine-metrics.mjs';

export type DraftAttachment = { id: number; file: globalThis.File };

export function DraftAttachmentChip({
  attachment: { file },
  disabled,
  onRemove,
}: {
  attachment: DraftAttachment;
  disabled: boolean;
  onRemove: () => void;
}) {
  const { t, locale } = useLanguage();
  const previewRef = useCallback((element: HTMLImageElement | null) => {
    if (!element) return;
    const url = URL.createObjectURL(file);
    element.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return (
    <li className="chat-attachment">
      {/^image\/(png|jpeg|gif|webp)$/.test(file.type) ? (
        <img alt="" ref={previewRef} />
      ) : <File size={18} />}
      <span className="chat-attachment-label" title={file.name}>
        <strong>{file.name}</strong>
        <small>{formatBytes(file.size, locale)}</small>
      </span>
      <button type="button" disabled={disabled} onClick={onRemove} aria-label={t('Remove the attachment {0}', file.name)} title={t('Remove attachment')}>
        <X size={15} />
      </button>
    </li>
  );
}

export function SentAttachments({ sessionId, files }: { sessionId: string; files: ChatAttachment[] }) {
  const { t, locale } = useLanguage();
  return (
    <ul className="chat-attachments" aria-label={t('Investments in communication')}>
      {files.map((file) => {
        const url = `/api/hub/sessions/${sessionId}/attachments/${file.id}`;
        return (
          <li key={file.id}>
            <a className="chat-attachment" href={url + '?download'} download={file.name} title={t('Download {0}', file.name)}>
              {file.imageType ? <img src={url} alt="" loading="lazy" /> : <File size={18} />}
              <span className="chat-attachment-label">
                <strong>{file.name}</strong>
                <small>{formatBytes(file.size, locale)}</small>
              </span>
            </a>
          </li>
        );
      })}
    </ul>
  );
}
