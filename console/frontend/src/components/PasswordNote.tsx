import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '../context/AuthContext';
import { formatDate } from '../i18n/format';
import { useChangeOwnPassword } from '../services/queries/users';
import { Button, Card, CardHeader, FormField, Input, OwnPasswordField } from '../ui';

/** Said on every page while somebody else's choice is the password of whoever is signed in, with the way to end that. */
export default function PasswordNote({ className }: { className?: string }) {
  const { t, i18n } = useTranslation('ui');
  const { user, refreshUser } = useAuth();
  const change = useChangeOwnPassword();
  const [own, setOwn] = useState('');
  const [chosen, setChosen] = useState('');
  if (!user?.password_set_by_other_at) return null;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await change.mutateAsync({ id: user.id, password: chosen, current_password: own });
    } catch {
      return; // Said below.
    }
    await refreshUser();
  };
  const { code, status } = (change.error ?? {}) as { code?: string; status?: number };

  return (
    <Card className={className}>
      <CardHeader
        as="h2"
        title={t('passwordNote.title')}
        description={t('passwordNote.body', {
          date: formatDate(i18n.language, String(user.password_set_by_other_at))
        })}
      />
      <form onSubmit={(event) => void save(event)} className="max-w-md space-y-4">
        <OwnPasswordField label={t('passwordNote.now')} value={own} onChange={setOwn} error={change.error} />
        <FormField label={t('passwordNote.chosen')} hint={t('passwordNote.hint')} required>
          <Input
            type="password"
            autoComplete="new-password"
            value={chosen}
            onChange={(event) => setChosen(event.target.value)}
          />
        </FormField>
        {change.isError && code !== 'own_password_wrong' && status !== 429 && (
          <p role="alert" className="text-body text-danger">
            {t('passwordNote.failed')}
          </p>
        )}
        <Button type="submit" variant="primary" loading={change.isPending} disabled={!own || [...chosen].length < 8}>
          {t('passwordNote.save')}
        </Button>
      </form>
    </Card>
  );
}
