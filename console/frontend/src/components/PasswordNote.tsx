import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { because } from '../services/because';
import { useAuth } from '../context/AuthContext';
import { formatDate } from '../i18n/format';
import { useChangeOwnPassword } from '../services/queries/users';
import { Button, Card, CardHeader, FormField, Input, OwnPasswordField, useToast } from '../ui';

/**
 * One's own password. Without `settings` it is the note on every page while somebody else's choice is the password of
 * whoever is signed in; with it, the card in Settings, which leaves that case to the note.
 */
export default function PasswordNote({ settings = false, className }: { settings?: boolean; className?: string }) {
  const { t, i18n } = useTranslation('ui');
  const { user, refreshUser } = useAuth();
  const { notify } = useToast();
  const change = useChangeOwnPassword();
  const [own, setOwn] = useState('');
  const [chosen, setChosen] = useState('');
  const since = user?.password_set_by_other_at;
  // The password this note was about is replaced, also while the account cannot be read again.
  const [replaced, setReplaced] = useState<unknown>(null);
  if (!user || Boolean(since) === settings || (since && since === replaced)) return null;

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
    document.getElementById('main-content')?.focus();
    if (!since) return;
    setReplaced(since);
    // A failure here takes nothing back: the password is changed, and the next reading says so.
    await refreshUser().catch(() => undefined);
  };
  const { code, status } = (change.error ?? {}) as { code?: string; status?: number };
  const unchanged = code === 'password_unchanged';

  return (
    <Card className={className}>
      <CardHeader
        as="h2"
        title={t(settings ? 'passwordNote.own' : 'passwordNote.title')}
        description={
          settings
            ? t('passwordNote.ownBody')
            : t('passwordNote.body', { date: formatDate(i18n.language, String(since)) })
        }
      />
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
    </Card>
  );
}
