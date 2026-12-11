'use client';

import { useLanguage } from '@/components/language';
import { useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import type {
  Hub,
  RemovalPreview,
  RemovalResult,
  RemovalTarget,
} from '@/lib/hub';
import type { Workspace } from '@/lib/use-workspace';
import { Modal, Field, ErrorText } from './hub-ui';

const labels = {
  chat: 'Delete this chat?',
  project: 'Delete this project?',
  service: 'Remove this service?',
  machine: 'Remove this machine?',
};
export function RemoveObject({
  target,
  ws,
  hub,
  onClose,
  onRemoved,
}: {
  target: RemovalTarget;
  ws: Workspace;
  hub: Hub;
  onClose: () => void;
  onRemoved: (result: RemovalResult) => void;
}) {
  const { t } = useLanguage();
  const [preview, setPreview] = useState<RemovalPreview | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [deleteChats, setDeleteChats] = useState(false),
    [allowUnclearedCredentials, setAllowUncleared] = useState(false),
    [confirmName, setConfirmName] = useState('');
  const url = `/hub/removals/${target.kind}/${target.id}`;
  const api = ws.api;
  useEffect(() => {
    let active = true;
    void api<RemovalPreview>(url)
      .then((value) => {
        if (active) setPreview(value);
      })
      .catch((e: Error) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [url, api]);
  const needsName =
    target.kind === 'machine' &&
    !!preview &&
    preview.chats + preview.projects + preview.services > 0;
  return (
    <Modal
      title={t(labels[target.kind])}
      description={t('“{0}” will be removed from MayPlane.', preview?.name || target.name)}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      {!preview && !error && (
        <p className="hub-note">{t('Checking the linked data…')}</p>
      )}
      {preview && (
        <>
          {target.kind === 'chat' && (
            <p className="hub-note">{t('This permanently removes the chat and its messages from MayPlane. Native agent history and project files stay on the machine.')}</p>
          )}
          {target.kind === 'project' && (
            <>
              <p className="hub-note">{t('The working directory and files stay on the machine. By default,')}{' '}
                {preview.chats}{' ' + t('chats will go to “No Project” with the previous working directory.')}</p>
              {preview.chats > 0 && (
                <label className="remove-option">
                  <input
                    type="checkbox"
                    checked={deleteChats}
                    disabled={busy}
                    onChange={(e) => setDeleteChats(e.target.checked)}
                  />
                  <span>{t('Also delete all project chats ({0}), including archived chats. Their history cannot be recovered.', preview.chats)}</span>
                </label>
              )}
            </>
          )}
          {target.kind === 'service' && (
            <p className="hub-note">{t('The card and the saved service settings will be removed from the dashboard, the app itself will continue to work: containers, files, domain and data on the server will be saved, projects and chats will remain.')}</p>
          )}
          {preview.detachedServices > 0 && (
            <p className="hub-note">{t('Disconnect from {0} linked service cards. The cards stay in Services.', preview.detachedServices)}</p>
          )}
          {target.kind === 'machine' && (
            <>
              <p className="hub-note">{t('Delete the connection, saved credentials, and associated panel data: {0} projects, {1} chats including archives, and {2} services. Chat history cannot be recovered.', preview.projects, preview.chats, preview.services)}</p>
              <p className="hub-note">{t('The machine will keep working. The files, apps, and the agents\' native history will be saved. The SSH consoles will close, the connector will lose access. The accounts in the settings will remain.')}</p>
              {preview.pendingCredentials > 0 && (
                <label className="remove-option remove-warning">
                  <input
                    type="checkbox"
                    checked={allowUnclearedCredentials}
                    disabled={busy}
                    onChange={(e) => setAllowUncleared(e.target.checked)}
                  />
                  <span>{t('Remove even though {0} credential copies could not be cleared. They may still work. Revoke them with the provider if needed. You may need to sign in again for OAuth.', preview.pendingCredentials)}</span>
                </label>
              )}
              {needsName && (
                <Field label={t('Enter the machine name to confirm')}>
                  <input
                    value={confirmName}
                    onChange={(e) => setConfirmName(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                  />
                </Field>
              )}
            </>
          )}
        </>
      )}
      <ErrorText error={error} />
      <div className="form-actions">
        <button
          type="button"
          className="hub-button"
          onClick={onClose}
          disabled={busy}
        >{t('Cancel')}</button>
        <button
          type="button"
          className="hub-button remove-confirm"
          disabled={
            !preview || busy || (needsName && confirmName !== preview.name)
          }
          onClick={() => {
            if (!preview || busy) return;
            setBusy(true);
            setError('');
            void ws
              .action<RemovalResult>(
                url,
                {
                  confirm: true,
                  revision: preview.revision,
                  deleteChats,
                  confirmName,
                  allowUnclearedCredentials,
                },
                'DELETE',
              )
              .then(async (result) => {
                onRemoved(result);
                await hub.refresh();
              })
              .catch((e: Error) => setError(e.message))
              .finally(() => setBusy(false));
          }}
        >
          <Trash2 size={15} />
          {busy ? t('Deleting…') : t('Remove from the panel')}
        </button>
      </div>
    </Modal>
  );
}
