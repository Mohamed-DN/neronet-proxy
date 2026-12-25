import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { because } from '../services/because';
import { useAuth } from '../context/AuthContext';
import { formatDate } from '../i18n/format';
import { useChangeOwnPassword } from '../services/queries/users';
import { Button, Card, CardHeader, FormField, Input, OwnPasswordField, useToast } from '../ui';

/** Choosing one's own password. `onDone` says it is saved; the other sessions of the account are over then. */
export function PasswordForm({ onDone }: { onDone?: () => void }) {
  const { t } = useTranslation('ui');
  const { user, refreshUser } = useAuth();
  const { notify } = useToast();
  const change = useChangeOwnPassword();
  const [own, setOwn] = useState('');
  const [chosen, setChosen] = useState('');
  if (!user) return null;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await change.mutateAsync({ id: user.id, password: chosen, current_password: own });
    } catch {
      return; // Said below.
    }
    setOwn('');
    setChosen('');
    notify(t('passwordNote.done'), { tone: 'success' });
    // The form goes, or its button is off: focus would fall to the page's body.
    if (onDone) onDone();
    else document.getElementById('main-content')?.focus();
    // A failure here takes nothing back: the password is changed, and the next reading says so.
    if (user.password_set_by_other_at) await refreshUser().catch(() => undefined);
  };
  const { code, status } = (change.error ?? {}) as { code?: string; status?: number };
  const unchanged = code === 'password_unchanged';

  return (
    <form onSubmit={(event) => void save(event)} className="max-w-md space-y-4">
      <OwnPasswordField label={t('passwordNote.now')} value={own} onChange={setOwn} error={change.error} />
      <FormField
        label={t('passwordNote.chosen')}
        hint={t('passwordNote.hint')}
        error={unchanged ? t('passwordNote.unchanged') : null}
        required
      >
        <Input
          type="password"
          autoComplete="new-password"
          value={chosen}
          onChange={(event) => setChosen(event.target.value)}
        />
      </FormField>
      {change.isError && !unchanged && code !== 'own_password_wrong' && status !== 429 && (
        <p role="alert" className="text-body text-danger">
          {because(t('passwordNote.failed'), change.error)}
        </p>
      )}
      <Button type="submit" variant="primary" loading={change.isPending} disabled={!own || [...chosen].length < 8}>
        {t('passwordNote.save')}
      </Button>
    </form>
  );
}

/**
 * On every page while somebody else could come in as whoever is signed in: they chose the password, or took the
 * authenticator away. A password of one's own ends it.
 */
export default function PasswordNote({ className }: { className?: string }) {
  const { t, i18n } = useTranslation('ui');
  const { user } = useAuth();
  const since = user?.password_set_by_other_at as string | null | undefined;
  // The password this note was about is replaced, also while the account cannot be read again.
  const [replaced, setReplaced] = useState<string | null>(null);
  if (!user || !since || since === replaced) return null;
  const reset = user.authenticator_reset_at;
  // The server writes both at once when it was the authenticator.
  const which = reset && reset >= since ? 'resetBody' : 'body';

  return (
    <Card className={className}>
      <CardHeader
        as="h2"
        title={t(which === 'body' ? 'passwordNote.title' : 'passwordNote.resetTitle')}
        description={t(`passwordNote.${which}`, {
          date: formatDate(i18n.language, since),
          who: user.authenticator_reset_by
        })}
      />
      <PasswordForm
        onDone={() => {
          setReplaced(since);
          document.getElementById('main-content')?.focus();
        }}
      />
    </Card>
  );
}
