'use client';

import { useLanguage } from '@/components/language';

import { lazy, Suspense, useEffect, useState } from 'react';
import type { FileMedia } from '@/lib/workspace-files';
import { ReadStatus } from './workspace-read';

const WorkspacePdf = lazy(() => import('./workspace-pdf'));

export function WorkspaceMedia({
  value,
  name,
}: {
  value: FileMedia;
  name: string;
}) {
  const { t } = useLanguage();
  const { data, mime } = value;
  const [preview, setPreview] = useState<{ url: string; blob: Blob }>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (data === undefined) return;
    let next: { url: string; blob: Blob };
    try {
      const decoded = atob(data);
      const bytes = new Uint8Array(decoded.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i);
      const blob = new Blob([bytes], { type: mime });
      next = { blob, url: URL.createObjectURL(blob) };
    } catch {
      // eslint-disable-next-line react/react-compiler -- Report failure creating the browser preview URL.
      setError('I couldn\'t read the file.');
      return;
    }
    // eslint-disable-next-line react/react-compiler -- Object URLs are allocated and revoked in this effect.
    setPreview(next);
    return () => URL.revokeObjectURL(next.url);
  }, [data, mime]);

  if (data === undefined)
    return (
      <p className="files-note">{t('Preview is available for files up to 10 MB.')}</p>
    );
  if (!preview) return <ReadStatus loading={!error} error={error} />;
  const { url, blob } = preview;
  const onError = () =>
    setError(t('It was not possible to reproduce or display the file.'));

  return (
    <div className="file-media">
      <a className="text-button" href={url} download={name}>{t('Download') + ' '}{name}
      </a>
      {error ? (
        <ReadStatus error={error} />
      ) : mime === 'application/pdf' ? (
        <Suspense fallback={<ReadStatus loading />}>
          <WorkspacePdf key={url} blob={blob} />
        </Suspense>
      ) : mime.startsWith('image/') ? (
        // eslint-disable-next-line nextjs/no-img-element -- The file is already a local blob URL.
        <img src={url} alt={name} onError={onError} />
      ) : mime.startsWith('audio/') ? (
        // eslint-disable-next-line jsx-a11y/media-has-caption -- Workspace audio may not include a captions file.
        <audio src={url} controls preload="metadata" onError={onError} />
      ) : mime.startsWith('video/') ? (
        // eslint-disable-next-line jsx-a11y/media-has-caption -- Workspace videos may not include a captions file.
        <video
          src={url}
          controls
          playsInline
          preload="metadata"
          onError={onError}
        />
      ) : null}
    </div>
  );
}
