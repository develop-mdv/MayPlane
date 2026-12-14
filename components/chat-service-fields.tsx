'use client';

import { useEffect, useState } from 'react';
import { LockKeyhole } from 'lucide-react';
import { useLanguage } from '@/components/language';
import type { Hub, HubService, ServiceInputField } from '@/lib/hub';
import { ErrorText, Field, Modal } from './hub-ui';

export type ChatServiceFieldSelection = {
  serviceId: string;
  fields: ServiceInputField[];
};

function FieldSelection({
  api,
  serviceId,
  initial,
  onSelect,
}: {
  api: Hub['api'];
  serviceId: string;
  initial: ServiceInputField[];
  onSelect: (fields: ServiceInputField[]) => void;
}) {
  const { t } = useLanguage();
  const [fields, setFields] = useState<ServiceInputField[] | null>(null);
  const [checked, setChecked] = useState(
    () => new Set(initial.map(({ revision }) => revision)),
  );
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api<{ fields: ServiceInputField[] }>(
      '/hub/services/' + serviceId + '/input-fields',
    ).then(
      (result) => {
        if (active) setFields(result.fields.filter(({ hasValue }) => hasValue));
      },
      (reason: Error) => {
        if (active) setError(reason.message);
      },
    );
    return () => {
      active = false;
    };
  }, [api, serviceId]);
  const selected =
    fields?.filter(({ revision }) => checked.has(revision)) ?? [];
  if (error) return <ErrorText error={error} />;
  if (!fields) return <output className="hub-note">{t('Loading…')}</output>;
  if (!fields.length)
    return (
      <p className="hub-note">
        {t('This service has no filled interactive fields.')}
      </p>
    );
  return (
    <>
      <ul className="service-input-field-list chat-service-field-options">
        {fields.map(({ id, type, label, revision }) => (
          <li key={id}>
            <label className="service-input-field-replace">
              <input
                type="checkbox"
                checked={checked.has(revision)}
                onChange={(event) => {
                  const next = new Set(checked);
                  if (event.target.checked) next.add(revision);
                  else next.delete(revision);
                  setChecked(next);
                }}
              />
              {type === 'secret' && (
                <LockKeyhole size={14} aria-label={t('Secret field')} />
              )}
              {label}
            </label>
          </li>
        ))}
      </ul>
      <div className="service-input-field-actions">
        <button
          type="button"
          className="hub-button primary"
          disabled={!selected.length}
          onClick={() => onSelect(selected)}
        >
          {t('Attach to next message')}
        </button>
      </div>
    </>
  );
}

export function ChatServiceFields({
  api,
  services,
  initialServiceId,
  initial,
  onAttach,
  onClose,
}: {
  api: Hub['api'];
  services: HubService[];
  initialServiceId?: string;
  initial: ChatServiceFieldSelection | null;
  onAttach: (selection: ChatServiceFieldSelection) => void;
  onClose: () => void;
}) {
  const { t } = useLanguage();
  const [serviceId, setServiceId] = useState(
    initial?.serviceId ?? initialServiceId ?? '',
  );
  return (
    <Modal
      title={t('Share service fields')}
      description={t(
        'The next message sends the selected values to the agent. Its native history and provider may retain them.',
      )}
      onClose={onClose}
    >
      <div className="service-input-field-form">
        <Field label={t('Service')}>
          <select
            value={serviceId}
            onChange={(event) => setServiceId(event.target.value)}
          >
            <option value="">{t('Select a service')}</option>
            {services.map((service) => (
              <option key={service.id} value={service.id}>
                {service.name}
              </option>
            ))}
          </select>
        </Field>
        {serviceId && (
          <FieldSelection
            key={serviceId}
            api={api}
            serviceId={serviceId}
            initial={initial?.serviceId === serviceId ? initial.fields : []}
            onSelect={(fields) => onAttach({ serviceId, fields })}
          />
        )}
      </div>
    </Modal>
  );
}
