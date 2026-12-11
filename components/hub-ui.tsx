'use client';

import { useLanguage } from '@/components/language';
import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { Copy, Check, X, LoaderCircle } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from './ui/dialog';

export function Modal({
  title,
  description,
  children,
  onClose,
  wide = false,
  className = '',
  initialFocus,
}: {
  title: string;
  description?: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
  className?: string;
  initialFocus?: ComponentProps<typeof DialogContent>['initialFocus'];
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className={`hub-modal ${wide ? 'hub-modal-wide' : ''} ${className}`} initialFocus={initialFocus}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}
export function CopyButton({
  value,
  label: customLabel,
  showLabel = false,
}: {
  value: string;
  label?: string;
  showLabel?: boolean;
}) {
  const { t } = useLanguage();
  const label = customLabel ?? t('Copy');
  const [copied, setCopied] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <>
      <button
        type="button"
        className={showLabel ? 'hub-button primary' : 'icon-button'}
        aria-label={copied ? t('Copied') : label}
        title={copied ? t('Copied') : label}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            setError('');
          } catch {
            setError(t('I couldn\'t copy it. Identify it manually.'));
          }
        }}
      >
        {copied ? <Check size={15} /> : <Copy size={15} />}
        {showLabel && (copied ? t('Copied') : label)}
      </button>
      {error && (
        <span role="alert" className="inline-error">
          {error}
        </span>
      )}
    </>
  );
}
export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <label className="hub-field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}
export function ErrorText({ error }: { error: string }) {
  const { t } = useLanguage();
  return error ? (
    <p className="hub-error" role="alert">
      {t(error)}
    </p>
  ) : null;
}
export function Submit({
  busy,
  disabled = false,
  children,
}: {
  busy: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button type="submit" className="hub-button primary" disabled={busy || disabled}>
      {busy && <LoaderCircle size={15} className="spin" />}
      {children}
    </button>
  );
}
export function Toast({
  message,
  onClose,
}: {
  message: string;
  onClose: () => void;
}) {
  const { t } = useLanguage();
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(onClose, 6000);
    return () => clearTimeout(timer);
  }, [message, onClose]);
  return message ? (
    <div className="hub-toast">
      <Check size={17} />
      <output>{message}</output>
      <button
        className="icon-button"
        onClick={onClose}
        aria-label={t('Close the notice')}
      >
        <X size={15} />
      </button>
    </div>
  ) : null;
}
