import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { formatDate } from '../i18n/format';
import { because } from '../services/because';
import {
  canPasskeys,
  useAddPasskey,
  usePasskeys,
  useRemovePasskey,
  wasCancelled,
  type Passkey
} from '../services/passkeys';
import { sharedProblem } from '../services/sharedProblem';
import { Button } from '../ui/Button';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { FormField } from '../ui/FormField';
import { WithHint } from '../ui/Hint';
import { Input } from '../ui/Input';
import { OwnPasswordField, isAboutPassword } from '../ui/OwnPasswordField';
import { useToast } from '../ui/Toast';

function AddPasskey({ codes, onEnd }: { codes: boolean; onEnd: () => void }) {
  const { t } = useTranslation(['signin', 'access', 'ui']);
  const { mutate, error, isPending } = useAddPasskey(onEnd);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const wrongCode = (error as { code?: string } | null)?.code === 'second_factor_invalid';
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => form.current?.focus(), []);

  return (
    <form
      ref={form}
      tabIndex={-1}
      aria-label={t('passkey.add')}
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        mutate({ name, current_password: password, totp_code: code.replace(/\s+/g, '') });
      }}
      className="max-w-md space-y-4 focus-visible:outline-focus"
    >
      <FormField label={t('passkey.name')} required>
        <Input maxLength={60} value={name} onChange={(event) => setName(event.target.value)} />
      </FormField>
      <OwnPasswordField label={t('access:app.password')} value={password} onChange={setPassword} error={error} />
      {codes && (
        <FormField label={t('access:app.oldCode')} error={wrongCode ? t('access:app.wrongCode') : null} required>
          <Input
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
        </FormField>
      )}
      {error && !wrongCode && !isAboutPassword(error) && !wasCancelled(error) && (
        <p role="alert" className="text-body text-danger">
          {(error as Error).name === 'InvalidStateError'
            ? t('passkey.why.InvalidStateError')
            : sharedProblem(error, t('access:app.failed'), t)}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" loading={isPending} disabled={!name.trim() || (codes && !code)}>
          {t('passkey.add')}
        </Button>
        <Button variant="ghost" onClick={onEnd}>
          {t('ui:dialog.cancel')}
        </Button>
      </div>
    </form>
  );
}

/** One's own passkeys. `changed`: the password was changed just now, and they still open the account. */
export function Passkeys({ changed }: { changed: boolean }) {
  const { t, i18n } = useTranslation(['signin', 'access']);
  const { notify } = useToast();
  const { data } = usePasskeys();
  const remove = useRemovePasskey();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Passkey | null>(null);
  const part = useRef<HTMLDivElement>(null);
  const kept = changed && Boolean(data?.passkeys.length);

  // Further down than the form that was just sent.
  useEffect(() => {
    if (kept) part.current?.focus();
  }, [kept]);

  if (!data) return null;
  const not = data.not_now ?? (canPasskeys() ? null : 'passkey_not_here');
  const day = (value: string) => ({ date: formatDate(i18n.language, value) });
  const end = () => {
    setAdding(false);
    part.current?.focus();
  };

  return (
    <div
      ref={part}
      tabIndex={-1}
      className="space-y-3 border-t border-border-subtle py-4 focus-visible:shadow-none focus-visible:outline-none"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <WithHint about={t('passkey.title')} hint={t('passkey.what')}>
          <h3 className="text-body font-bold text-ink">{t('passkey.title')}</h3>
        </WithHint>
        {not ? (
          <p className="text-body text-muted">{t(`passkey.why.${not}`)}</p>
        ) : (
          !adding && <Button onClick={() => setAdding(true)}>{t('passkey.add')}</Button>
        )}
      </div>
      {adding && <AddPasskey codes={data.code_needed} onEnd={end} />}
      {kept && (
        <p role="status" className="text-body text-content">
          {t('passkey.kept')}
        </p>
      )}
      {data.passkeys.map((one) => (
        <div key={one.id} className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 break-words text-body text-content">
            {one.name}
            <span className="block text-muted">
              {[
                t('passkey.added', day(one.created_at)),
                one.last_used_at && t('passkey.used', day(one.last_used_at)),
                one.host !== location.hostname && one.host
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </p>
          <Button aria-label={`${t('passkey.remove')}: ${one.name}`} onClick={() => setRemoving(one)}>
            {t('passkey.remove')}
          </Button>
        </div>
      ))}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={() => setRemoving(null)}
        title={t('passkey.removeTitle', { name: removing?.name })}
        description={t('passkey.removeBody')}
        confirmLabel={t('passkey.remove')}
        busy={remove.isPending}
        returnFocus={() => part.current}
        onConfirm={() =>
          remove.mutate(removing!.id, {
            onSuccess: () => setRemoving(null),
            onError: (error) => notify(because(t('access:app.failed'), error), { tone: 'danger' })
          })
        }
      />
    </div>
  );
}
