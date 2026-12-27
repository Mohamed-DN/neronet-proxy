import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiError } from '../../services/apiClient';
import { Button, Dialog, FormField, Input, OwnPasswordField, isAboutPassword, type ButtonProps } from '../../ui';

export const codeOf = (error: unknown) => (error instanceof ApiError ? (error.code ?? '') : '');

/** What went wrong, for the ears too. */
export function Refusal({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-body text-danger">
      {children}
    </p>
  );
}

/** A form in a dialog, with one button that does it. `other` stands beside that button in the place of "Cancel". */
export function FormDialog({
  title,
  action,
  variant = 'primary',
  busy,
  ready,
  other,
  onSubmit,
  onClose,
  children
}: {
  title: string;
  action: string;
  variant?: ButtonProps['variant'];
  busy: boolean;
  ready: boolean;
  other?: { label: string; act: () => void };
  onSubmit: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation('ui');
  const formId = useId();
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={title}
      footer={
        <>
          <Button variant="ghost" onClick={other?.act ?? onClose} disabled={busy}>
            {other?.label ?? t('dialog.cancel')}
          </Button>
          <Button type="submit" form={formId} variant={variant} loading={busy} disabled={!ready}>
            {action}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-4 text-body text-content"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready && !busy) onSubmit();
        }}
      >
        {children}
      </form>
    </Dialog>
  );
}

/**
 * The own password and, with `codes`, the code of the app: the two fields, what they send, and whether `error` is about
 * one of them and so already told there.
 */
export function useProof(error: unknown, codes: boolean) {
  const { t } = useTranslation('access');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const aboutCode = /^second_factor_(required|invalid)$/.test(codeOf(error));
  return {
    told: aboutCode || isAboutPassword(error),
    sent: { current_password: password, ...(code.trim() && { totp_code: code.replace(/\s+/g, '') }) },
    fields: (
      <>
        <OwnPasswordField optional value={password} onChange={setPassword} error={error} />
        {(codes || aboutCode) && (
          <FormField label={t('member.code')} error={aboutCode ? t('app.wrongCode') : null} required>
            <Input
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </FormField>
        )}
      </>
    )
  };
}
