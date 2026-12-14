'use client';

import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import {
  Eye,
  EyeOff,
  LockKeyhole,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useLanguage } from '@/components/language';
import type {
  Hub,
  ServiceInputField,
  ServiceInputFieldDefinition,
} from '@/lib/hub';
import { CopyButton, ErrorText, Field } from './hub-ui';

export function ServiceInputFieldPreview({
  fields,
}: {
  fields: ServiceInputFieldDefinition[];
}) {
  const { t } = useLanguage();
  return (
    <dl className="service-widget-list rows">
      {fields.map((field, index) => (
        <div key={index}>
          <dt>{field.label}</dt>
          <dd>{t(field.type === 'secret' ? 'Secret field' : 'Text field')}</dd>
        </div>
      ))}
    </dl>
  );
}

function FieldForm({
  field,
  initialValue = '',
  onSave,
  onCancel,
}: {
  field?: ServiceInputField;
  initialValue?: string;
  onSave: (body: {
    label: string;
    type: ServiceInputField['type'];
    value?: string;
  }) => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useLanguage();
  const [label, setLabel] = useState(field?.label ?? '');
  const [type, setType] = useState(field?.type ?? 'text');
  const [value, setValue] = useState(initialValue);
  const [replace, setReplace] = useState(
    !field?.hasValue || field.type === 'text',
  );
  const [showInput, setShowInput] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const maskedInput = type === 'secret' && !showInput;
  const multiline = /[\r\n]/.test(value);
  async function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      await onSave({ label, type, ...(replace ? { value } : {}) });
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <form
      className="service-input-field-form"
      autoComplete="off"
      onSubmit={(event) => void save(event)}
    >
      <Field label={t('Field name')}>
        <input
          required
          value={label}
          onChange={(event) => setLabel(event.target.value)}
        />
      </Field>
      {!field && (
        <Field label={t('Field type')}>
          <select
            value={type}
            onChange={(event) =>
              setType(event.target.value as ServiceInputField['type'])
            }
          >
            <option value="text">{t('Text field')}</option>
            <option value="secret">{t('Secret field')}</option>
          </select>
        </Field>
      )}
      {field?.type === 'secret' && field.hasValue && (
        <label className="service-input-field-replace">
          <input
            type="checkbox"
            checked={replace}
            onChange={(event) => setReplace(event.target.checked)}
          />
          {t('Replace saved value')}
        </label>
      )}
      {replace && (
        <div className="service-input-field-form">
          <Field label={t('Value')}>
            {maskedInput ? (
              <input
                type="password"
                autoComplete="new-password"
                value={multiline ? '********' : value}
                readOnly={multiline}
                onChange={(event) => setValue(event.target.value)}
                onPaste={(event) => {
                  const text = event.clipboardData.getData('text');
                  if (!/[\r\n]/.test(text)) return;
                  event.preventDefault();
                  if (multiline) return;
                  const { selectionStart, selectionEnd } = event.currentTarget;
                  setValue(
                    value.slice(0, selectionStart ?? 0) +
                      text +
                      value.slice(selectionEnd ?? value.length),
                  );
                }}
              />
            ) : (
              <textarea
                rows={3}
                value={value}
                spellCheck={type !== 'secret'}
                autoCorrect={type === 'secret' ? 'off' : undefined}
                autoCapitalize={type === 'secret' ? 'off' : undefined}
                onChange={(event) => setValue(event.target.value)}
              />
            )}
          </Field>
          {type === 'secret' && (
            <div className="service-input-field-actions">
              <button
                type="button"
                className="hub-button"
                onClick={() => setShowInput(!showInput)}
              >
                {showInput ? <EyeOff size={15} /> : <Eye size={15} />}{' '}
                {t(showInput ? 'Hide entered value' : 'Show entered value')}
              </button>
            </div>
          )}
        </div>
      )}
      <ErrorText error={error} />
      <div className="service-input-field-actions">
        <button
          type="submit"
          className="hub-button primary"
          disabled={saving || !label.trim()}
        >
          {t('Save')}
        </button>
        <button
          type="button"
          className="hub-button"
          onClick={onCancel}
          disabled={saving}
        >
          {t('Cancel')}
        </button>
      </div>
    </form>
  );
}

function InputFieldRow({
  field,
  api,
  path,
  onChange,
  onRemove,
}: {
  field: ServiceInputField;
  api: Hub['api'];
  path: string;
  onChange: (field: ServiceInputField) => void;
  onRemove: () => void;
}) {
  const { t } = useLanguage();
  const [visibleValue, setVisibleValue] = useState<string | null>(null);
  const [editValue, setEditValue] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const viewing = useRef(0);
  const secret = field.type === 'secret';
  const shown = visibleValue !== null;

  useEffect(() => {
    if (!secret) return;
    function hideOnBackground() {
      if (!document.hidden) return;
      viewing.current += 1;
      setVisibleValue(null);
    }
    document.addEventListener('visibilitychange', hideOnBackground);
    return () =>
      document.removeEventListener('visibilitychange', hideOnBackground);
  }, [secret]);
  useEffect(() => {
    if (!secret || !shown) return;
    const timer = window.setTimeout(() => setVisibleValue(null), 30_000);
    return () => window.clearTimeout(timer);
  }, [secret, shown]);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function readValue() {
    const result = await api<{ value: string; revision: string }>(
      path + '/reveal',
      'POST',
      {},
    );
    if (result.revision !== field.revision) {
      throw new Error(
        t('This field changed. Refresh the fields and try again.'),
      );
    }
    return result.value;
  }
  function toggleValue() {
    if (shown) {
      setVisibleValue(null);
      return;
    }
    const request = ++viewing.current;
    void perform(async () => {
      const value = await readValue();
      if (request === viewing.current && (!secret || !document.hidden))
        setVisibleValue(value);
    });
  }
  function edit() {
    setVisibleValue(null);
    void perform(async () =>
      setEditValue(secret || !field.hasValue ? '' : await readValue()),
    );
  }
  function remove() {
    if (!window.confirm(t('Delete this field and its saved value?'))) return;
    setVisibleValue(null);
    void perform(async () => {
      await api(path, 'DELETE', { revision: field.revision });
      onRemove();
    });
  }

  return (
    <li className="service-input-field">
      <div className="service-input-field-heading">
        <strong>
          {secret && <LockKeyhole size={14} aria-label={t('Secret field')} />}{' '}
          {field.label}
        </strong>
        {editValue === null && (
          <div className="service-input-field-actions">
            {field.hasValue && (
              <button
                type="button"
                className="hub-button"
                disabled={busy}
                onClick={toggleValue}
                aria-expanded={shown}
              >
                {shown ? <EyeOff size={15} /> : <Eye size={15} />}{' '}
                {t(shown ? 'Hide' : 'Show')}
              </button>
            )}
            {shown && <CopyButton value={visibleValue} />}
            <button
              type="button"
              className="icon-button"
              disabled={busy}
              onClick={edit}
              aria-label={t('Edit')}
              title={t('Edit')}
            >
              <Pencil size={15} />
            </button>
            <button
              type="button"
              className="icon-button"
              disabled={busy}
              onClick={remove}
              aria-label={t('Delete')}
              title={t('Delete')}
            >
              <Trash2 size={15} />
            </button>
          </div>
        )}
      </div>
      {editValue !== null ? (
        <FieldForm
          field={field}
          initialValue={editValue}
          onCancel={() => setEditValue(null)}
          onSave={async (body) => {
            const updated = await api<ServiceInputField>(path, 'PATCH', {
              ...body,
              revision: field.revision,
            });
            onChange(updated);
          }}
        />
      ) : shown ? (
        <pre className="service-input-field-value">{visibleValue}</pre>
      ) : (
        <span className="hub-note">
          {field.hasValue
            ? secret
              ? '********'
              : t('Value saved')
            : t('Empty field')}
        </span>
      )}
      <ErrorText error={error} />
    </li>
  );
}

export function ServiceInputFields({
  serviceId,
  api,
}: {
  serviceId: string;
  api: Hub['api'];
}) {
  const { t } = useLanguage();
  const [fields, setFields] = useState<ServiceInputField[]>([]);
  const [adding, setAdding] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const path = '/hub/services/' + serviceId + '/input-fields';
  useEffect(() => {
    let active = true;
    api<{ fields: ServiceInputField[] }>(path)
      .then(
        (result) => {
          if (active) setFields(result.fields);
        },
        (reason: Error) => {
          if (active) setError(reason.message);
        },
      )
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, path, refresh]);
  return (
    <section className="detail-card service-detail-card service-extra-details service-input-fields">
      <div className="service-related-heading">
        <h2>{t('Interactive fields')}</h2>
        <div className="service-input-field-actions">
          <button
            type="button"
            className="icon-button"
            disabled={loading || adding}
            aria-label={t('Refresh fields')}
            title={t('Refresh fields')}
            onClick={() => {
              setError('');
              setLoading(true);
              setRefresh((n) => n + 1);
            }}
          >
            <RefreshCw size={15} />
          </button>
          <button
            type="button"
            className="hub-button"
            disabled={loading || adding}
            onClick={() => setAdding(true)}
          >
            <Plus size={15} /> {t('Add field')}
          </button>
        </div>
      </div>
      <ErrorText error={error} />
      {loading && <output className="hub-note">{t('Loading…')}</output>}
      {!loading && fields.length > 0 && (
        <ul className="service-input-field-list">
          {fields.map((field) => (
            <InputFieldRow
              key={field.id + field.revision}
              field={field}
              api={api}
              path={path + '/' + field.id}
              onChange={(updated) =>
                setFields((rows) =>
                  rows.map((row) => (row.id === updated.id ? updated : row)),
                )
              }
              onRemove={() =>
                setFields((rows) => rows.filter((row) => row.id !== field.id))
              }
            />
          ))}
        </ul>
      )}
      {adding && (
        <FieldForm
          onCancel={() => setAdding(false)}
          onSave={async (body) => {
            const field = await api<ServiceInputField>(path, 'POST', body);
            setFields((rows) => [...rows, field]);
            setAdding(false);
          }}
        />
      )}
    </section>
  );
}
