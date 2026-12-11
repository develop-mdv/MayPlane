'use client';

import { useLanguage } from '@/components/language';

import { useEffect, useRef, useState } from 'react';
import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type RenderTask,
} from 'pdfjs-dist';
// eslint-disable-next-line import/default -- Vite exports the worker asset URL as the default.
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { ReadStatus } from './workspace-read';

GlobalWorkerOptions.workerSrc = workerUrl;

export default function WorkspacePdf({ blob }: { blob: Blob }) {
  const { t } = useLanguage();
  const [document, setDocument] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  const [rendered, setRendered] = useState(0);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    let current = true;
    let task: PDFDocumentLoadingTask | undefined;
    void blob
      .arrayBuffer()
      .then((data) => {
        if (!current) return;
        task = getDocument({
          data,
          useWasm: false,
          canvasMaxAreaInBytes: 16 * 1024 * 1024,
        });
        return task.promise.then((pdf) => {
          if (current) setDocument(pdf);
        });
      })
      .catch(() => {
        if (current) setError('Couldn\'t open the PDF.');
      });
    return () => {
      current = false;
      void task?.destroy().catch(() => {});
    };
  }, [blob]);

  useEffect(() => {
    const target = canvas.current;
    if (!document || !target) return;
    let current = true;
    let render: RenderTask | undefined;
    void document
      .getPage(page)
      .then((source) => {
        if (!current) return;
        const base = source.getViewport({ scale: 1 });
        const scale = Math.min(2, 1600 / Math.max(base.width, base.height));
        const viewport = source.getViewport({ scale });
        target.width = Math.ceil(viewport.width);
        target.height = Math.ceil(viewport.height);
        render = source.render({ canvas: target, viewport });
        return render.promise.then(() => {
          if (current) setRendered(page);
        });
      })
      .catch(() => {
        if (current) setError('It was not possible to display the PDF page.');
      });
    return () => {
      current = false;
      render?.cancel();
    };
  }, [document, page]);

  return (
    <div className="file-pdf">
      {document && (
        <div className="file-pdf-pages">
          <button
            type="button"
            className="hub-button"
            disabled={page === 1}
            onClick={() => {
              setError('');
              setPage(page - 1);
            }}
          >{t('Get back')}</button>
          <output>
            {page} / {document.numPages}
          </output>
          <button
            type="button"
            className="hub-button"
            disabled={page === document.numPages}
            onClick={() => {
              setError('');
              setPage(page + 1);
            }}
          >{t('Go ahead')}</button>
        </div>
      )}
      <ReadStatus loading={!error && rendered !== page} error={error} />
      <canvas
        ref={canvas}
        hidden={rendered !== page || !!error}
        // eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- PDF pages are rendered on a canvas.
        role="img"
        aria-label={t('Page {0}', page)}
      />
    </div>
  );
}
