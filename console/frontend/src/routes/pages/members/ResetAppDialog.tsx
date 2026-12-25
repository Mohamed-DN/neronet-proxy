import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { because } from '../../../services/because';
import { useResetAuthenticator, type Member } from '../../../services/queries/members';
import { Button, Dialog, FormField, Input, OwnPasswordField, useToast } from '../../../ui';

const REFUSED = ['own_authenticator_needed', 'is_an_owner', 'no_authenticator', 'belongs_elsewhere'];

/** For a member who lost the phone and the recovery codes: takes their code app away, so that they connect a new one. */
export default function ResetAppDialog({
  member,
  orgId,
  onClose
}: {
  member: Member;
  orgId: string;
  onClose: () => void;
}) {
  const { t } = useTranslation(['access', 'ui']);
  const { notify } = useToast();
  const reset = useResetAuthenticator(orgId);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const name = member.username;
  const error = reset.error as { code?: string; status?: number } | null;
  const aboutPassword = /^(own_password_|sign_in_again)/.test(error?.code ?? '') || error?.status === 429;
  const aboutCode = /^second_factor_/.test(error?.code ?? '');
  const refused = REFUSED.find((known) => known === error?.code);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await reset.mutateAsync({ userId: member.user_id, current_password: password, code: code.replace(/\s+/g, '') });
      notify(t('member.done', { name }), { tone: 'success' });
      onClose();
    } catch {
      // Said in the form.
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('member.title', { name })}
      description={t('member.body')}
    >
      <form onSubmit={(event) => void submit(event)} className="space-y-4">
        <ul className="list-disc space-y-1.5 pl-5 text-body text-content">
          <li>{t('member.sure', { name })}</li>
          <li>{t('member.next')}</li>
          <li>{t('member.told', { name })}</li>
        </ul>
        <OwnPasswordField value={password} onChange={setPassword} error={error} />
        <FormField label={t('member.code')} error={aboutCode ? t('app.wrongCode') : null} required>
          <Input
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
        </FormField>
        {error && !aboutPassword && !aboutCode && (
          <p role="alert" className="text-body text-danger">
            {refused ? t(`member.${refused}`) : because(t('member.failed'), error)}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onClose}>{t('ui:dialog.cancel')}</Button>
          <Button type="submit" variant="danger" loading={reset.isPending} disabled={!code.trim()}>
            {t('member.confirm')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
