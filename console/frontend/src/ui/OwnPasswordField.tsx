import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { askAgainNextTime } from '../services/sharedSignIn';
import { FormField } from './FormField';
import { Input } from './Input';

const REASONS = ['own_password_needed', 'own_password_wrong', 'sign_in_again', 'authority_too_recent'];

const reasonOf = (error: unknown) => {
  const { status, code } = (error ?? {}) as { status?: number; code?: string | null };
  return status === 429 ? 'too_many' : REASONS.find((known) => known === code);
};

/** Whether the field below tells what went wrong, so that the page does not say it a second time. */
export const isAboutPassword = (error: unknown): boolean => reasonOf(error) !== undefined;

/**
 * The password of the person at the console, asked again before something a stolen session must not do. With
 * `optional` it may stay empty: an account of a company's sign-in has none, and the server says what it wants instead. `error` is what the last
 * attempt failed with; what has nothing to do with the password is left to the page.
 */
export function OwnPasswordField({
  value,
  onChange,
  error,
  optional = false,
  label
}: {
  value: string;
  onChange: (value: string) => void;
  error?: unknown;
  optional?: boolean;
  label?: string;
}) {
  const { t } = useTranslation('ui');
  const reason = reasonOf(error);
  // Signing out and in again helps only if NeroID asks who it is.
  useEffect(() => {
    if (reason === 'sign_in_again') askAgainNextTime();
  }, [reason]);
  return (
    <FormField
      label={label ?? t('ownPassword.label')}
      hint={optional ? t('ownPassword.hint') : undefined}
      required={!optional}
      error={reason ? t(`ownPassword.${reason}`) : null}
    >
      <Input
        type="password"
        autoComplete="current-password"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </FormField>
  );
}
