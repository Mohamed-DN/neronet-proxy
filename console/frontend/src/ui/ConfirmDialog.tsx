import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from './Button';
import { Dialog } from './Dialog';
import { FormField } from './FormField';
import { Input } from './Input';
import { OwnPasswordField } from './OwnPasswordField';

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** What will happen, in plain words, including what cannot be undone. */
  description: string;
  /**
   * When present, the confirm button stays disabled until the operator types
   * this exact string. Use it for anything that destroys data or keys.
   */
  confirmPhrase?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** `danger` for destructive actions, which is what the phrase is for. */
  tone?: 'primary' | 'danger';
  /** Asks for the password of the person at the console too; onConfirm is given it. */
  askPassword?: boolean;
  /** What the last attempt failed with, shown at the password when it is about that. */
  passwordError?: unknown;
  onConfirm: (password: string) => void;
  busy?: boolean;
  /** Holds the confirmation back while what it would do is still being worked out. */
  disabled?: boolean;
  /** See Dialog. */
  returnFocus?: () => HTMLElement | null | undefined;
  children?: React.ReactNode;
}

/** The words to type before something that cannot be taken back, for a dialog with more to fill in too. */
export function PhraseField({
  phrase,
  value,
  onChange
}: {
  phrase: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation('ui');
  // The sentence marks with <1></1> where the word to type stands.
  const [before, , after] = t('confirm.prompt').split(/<\/?1>/);
  return (
    <div className="flex flex-col gap-2">
      <p className="text-caption text-content">
        {before}
        <code className="font-mono text-danger">{phrase}</code>
        {after}
      </p>
      <FormField label={t('confirm.label')} error={value && value !== phrase ? t('confirm.mismatch') : null}>
        <Input
          mono
          value={value}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => onChange(event.target.value)}
        />
      </FormField>
    </div>
  );
}

/**
 * Confirmation for an action that cannot be taken back.
 *
 * A dialog with a Confirm button is a speed bump; typing the name of the thing
 * being destroyed is a decision. The phrase is compared exactly, and the button
 * carries no default focus, so Enter on an open dialog does not destroy
 * anything.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmPhrase,
  confirmLabel,
  cancelLabel,
  tone = 'primary',
  askPassword = false,
  passwordError,
  onConfirm,
  busy = false,
  disabled = false,
  returnFocus,
  children
}: ConfirmDialogProps) {
  const { t } = useTranslation('ui');
  const [typed, setTyped] = useState('');
  const [password, setPassword] = useState('');

  // A phrase typed for one node must not carry over to the next dialog.
  useEffect(() => {
    if (open) return;
    setTyped('');
    setPassword('');
  }, [open]);

  const satisfied = !disabled && (!confirmPhrase || typed === confirmPhrase);
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      size="sm"
      returnFocus={returnFocus}
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>{cancelLabel ?? t('dialog.cancel')}</Button>
          <Button
            variant={tone === 'danger' ? 'danger' : 'primary'}
            disabled={!satisfied}
            loading={busy}
            onClick={() => onConfirm(password)}
          >
            {confirmLabel ?? t('dialog.confirm')}
          </Button>
        </>
      }
    >
      {children}
      {confirmPhrase && (
        <div className="mt-3">
          <PhraseField phrase={confirmPhrase} value={typed} onChange={setTyped} />
        </div>
      )}
      {askPassword && (
        <div className="mt-3">
          <OwnPasswordField value={password} onChange={setPassword} optional error={passwordError} />
        </div>
      )}
    </Dialog>
  );
}
