import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import type { Member } from '../../../services/queries/members';
import { useDisconnectPerson } from '../../../services/queries/sharedSignIn';
import { sharedProblem } from '../../../services/sharedProblem';
import { Button, Dialog, FormField, Input, OwnPasswordField, useToast } from '../../../ui';

/** Takes somebody's account off NeroID, for a person who cannot sign in there any more. */
export default function SharedDisconnectDialog({
  member,
  orgId,
  onClose,
  returnFocus
}: {
  member: Member;
  orgId: string;
  onClose: (disconnected: boolean) => void;
  returnFocus: () => HTMLElement | null;
}) {
  const { t } = useTranslation(['signin', 'ui']);
  const { notify } = useToast();
  const disconnect = useDisconnectPerson(orgId);
  const [password, setPassword] = useState('');
  // Also for a second attempt, when only the step after it was refused.
  const [needsPassword] = useState(member.has_password === false);
  const [theirs, setTheirs] = useState('');
  const failed = disconnect.error;
  const passwordFailed = /^own_password_/.test(failed?.code ?? '') || failed?.status === 429;
  const weak = needsPassword && failed?.status === 400 && !passwordFailed;
  const name = member.username;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await disconnect.mutateAsync({
        userId: member.user_id,
        current_password: password,
        ...(needsPassword ? { password: theirs } : {})
      });
      notify(t('person.done', { name }), { tone: 'success' });
      onClose(true);
    } catch {
      // Said in the form.
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose(false)}
      returnFocus={returnFocus}
      title={t('person.title', { name })}
      description={t(needsPassword ? 'person.noPassword' : 'person.body', { name })}
    >
      <form onSubmit={(event) => void submit(event)} className="space-y-4">
        <ul className="list-disc space-y-1.5 pl-5 text-body text-content">
          {/* NeroID made this account, so there is no earlier role to go back to. */}
          <li>{t(needsPassword ? 'person.roleStays' : 'person.role')}</li>
          <li>{t('person.sessions', { name })}</li>
        </ul>
        {needsPassword && (
          <FormField
            label={t('person.theirs', { name })}
            hint={t('person.theirsHint')}
            error={weak ? t('person.weak') : null}
            required
          >
            <Input
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={theirs}
              onChange={(event) => setTheirs(event.target.value)}
            />
          </FormField>
        )}
        <OwnPasswordField label={t('account.password')} value={password} onChange={setPassword} error={failed} />
        {failed && !passwordFailed && !weak && (
          <p role="alert" className="text-body text-danger">
            {sharedProblem(failed, t('person.failed'), t)}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={() => onClose(false)}>{t('ui:dialog.cancel')}</Button>
          <Button
            type="submit"
            variant="danger"
            loading={disconnect.isPending}
            disabled={!password || (needsPassword && theirs.length < 8)}
          >
            {t('account.disconnect')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
