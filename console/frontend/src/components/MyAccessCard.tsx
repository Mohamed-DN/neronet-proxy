import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '../context/AuthContext';
import { formatDate } from '../i18n/format';
import { because } from '../services/because';
import { useSharedAccount } from '../services/queries/sharedSignIn';
import { useRevokeUserSessions } from '../services/queries/users';
import { confirmAuthenticator, startAuthenticator, type MfaEnrolment } from '../services/session';
import { Button } from '../ui/Button';
import { Card, CardHeader } from '../ui/Card';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { FormField } from '../ui/FormField';
import { Input } from '../ui/Input';
import { OwnPasswordField, isAboutPassword } from '../ui/OwnPasswordField';
import { useToast } from '../ui/Toast';
import { AuthenticatorSetup } from './AuthenticatorSetup';
import { Passkeys } from './Passkeys';
import { PasswordForm } from './PasswordNote';
import { WithHint } from '../ui/Hint';

const codeOf = (error: unknown) => (error as { code?: string | null } | null)?.code ?? '';

/** Connects a code app, or a new one in place of the old: first who one is, then the new app shows that it works. */
function CodeAppForm({ enrolled, onEnd }: { enrolled: boolean; onEnd: (done: boolean) => void }) {
  const { t } = useTranslation('access');
  const [lost, setLost] = useState(false);
  const [password, setPassword] = useState('');
  const [proof, setProof] = useState('');
  const [setup, setSetup] = useState<MfaEnrolment | null>(null);
  const [saved, setSaved] = useState(false);
  const [code, setCode] = useState('');
  const [failed, setFailed] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);

  // Each step replaces the one before, with what had the focus.
  useEffect(() => form.current?.focus(), [setup]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(null);
    try {
      if (setup) {
        await confirmAuthenticator(code.replace(/\s+/g, ''));
        onEnd(true);
        return;
      }
      const old = lost ? { recovery_code: proof.trim() } : { current_code: proof.replace(/\s+/g, '') };
      setSetup(await startAuthenticator({ current_password: password, ...(enrolled ? old : {}) }));
    } catch (error) {
      setFailed(error);
    } finally {
      setBusy(false);
    }
  };

  const wrongCode = codeOf(failed) === 'second_factor_invalid';
  const codeError = wrongCode ? t(!setup && lost ? 'app.wrongRecovery' : 'app.wrongCode') : null;

  return (
    <form
      ref={form}
      tabIndex={-1}
      aria-label={t(enrolled ? 'app.change' : 'app.turnOn')}
      onSubmit={(event) => void submit(event)}
      className="max-w-md space-y-4 focus-visible:outline-focus"
    >
      {setup ? (
        <>
          <AuthenticatorSetup enrolment={setup} saved={saved} onSaved={setSaved} intro={t('app.scan')} />
          <FormField
            label={t('app.newCode')}
            hint={enrolled ? t('app.newCodeHint') : undefined}
            error={codeError}
            required
          >
            <Input
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
          </FormField>
        </>
      ) : (
        <>
          <OwnPasswordField label={t('app.password')} value={password} onChange={setPassword} error={failed} />
          {enrolled && (
            <FormField
              label={t(lost ? 'app.recovery' : 'app.oldCode')}
              hint={t(lost ? 'app.recoveryHint' : 'app.oldCodeHint')}
              error={codeError}
              required
            >
              <Input
                inputMode={lost ? 'text' : 'numeric'}
                autoComplete="one-time-code"
                value={proof}
                onChange={(event) => setProof(event.target.value)}
              />
            </FormField>
          )}
          {enrolled && (
            <Button
              variant="ghost"
              onClick={() => {
                setLost(!lost);
                setProof('');
                setFailed(null);
              }}
            >
              {t(lost ? 'app.haveIt' : 'app.lost')}
            </Button>
          )}
        </>
      )}
      {failed !== null && !wrongCode && !(isAboutPassword(failed) && !setup) && (
        <p role="alert" className="text-body text-danger">
          {because(t('app.failed'), failed)}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          variant="primary"
          loading={busy}
          disabled={setup ? !saved || !code : enrolled && !proof.trim()}
        >
          {t(setup ? 'app.finish' : 'app.next')}
        </Button>
        <Button variant="ghost" onClick={() => onEnd(false)}>
          {t('ui:dialog.cancel')}
        </Button>
      </div>
    </form>
  );
}

/** How whoever is signed in comes in: their password, their authenticator app, their passkeys, and leaving every place at once. */
export default function MyAccessCard({ className }: { className?: string }) {
  const { t, i18n } = useTranslation(['access', 'ui']);
  const { user, refreshUser, logout } = useAuth();
  const { notify } = useToast();
  const shared = useSharedAccount();
  const leave = useRevokeUserSessions();
  const [open, setOpen] = useState<'password' | 'app' | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [changed, setChanged] = useState(false);
  const card = useRef<HTMLDivElement>(null);
  if (!user) return null;

  const enrolled = Boolean(user.totp_enabled);
  const reset = user.authenticator_reset_at;
  const end = () => {
    setOpen(null);
    card.current?.focus();
  };
  const row = 'flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle py-4';

  return (
    <Card className={className}>
      <div ref={card} tabIndex={-1} className="focus-visible:shadow-none focus-visible:outline-none">
        <CardHeader as="h2" title={t('title')} hint={t('body', { name: user.username })} />
      </div>

      {/* An account that came from NeroID has none, and one that somebody else chose is asked for at the top. */}
      {shared.data?.has_password !== false && !user.password_set_by_other_at && (
        <div className={row}>
          <h3 className="text-body font-bold text-ink">{t('password.title')}</h3>
          {open === 'password' ? (
            <div className="w-full space-y-3">
              <p className="text-body text-muted">{t('password.body')}</p>
              <PasswordForm
                onDone={() => {
                  end();
                  setChanged(true);
                }}
              />
              <Button variant="ghost" onClick={end}>
                {t('ui:dialog.cancel')}
              </Button>
            </div>
          ) : (
            <Button onClick={() => setOpen('password')}>{t('password.change')}</Button>
          )}
        </div>
      )}

      <div className={row}>
        <div className="min-w-0 max-w-[48ch]">
          <WithHint about={t('app.title')} hint={t('app.what')}>
            <h3 className="text-body font-bold text-ink">{t('app.title')}</h3>
          </WithHint>
          <p className="text-body text-muted">{t(enrolled ? 'app.on' : 'app.off')}</p>
          {reset && (
            <p className="text-body text-muted">
              {t('app.reset', { who: user.authenticator_reset_by, date: formatDate(i18n.language, reset) })}
            </p>
          )}
        </div>
        {open === 'app' ? (
          <div className="w-full">
            <CodeAppForm
              enrolled={enrolled}
              onEnd={(done) => {
                end();
                if (!done) return;
                notify(t('app.done'), { tone: 'success' });
                void refreshUser();
              }}
            />
          </div>
        ) : (
          <Button onClick={() => setOpen('app')}>{t(enrolled ? 'app.change' : 'app.turnOn')}</Button>
        )}
      </div>

      <Passkeys changed={changed} />

      <div className={row}>
        <div className="min-w-0 max-w-[48ch]">
          <WithHint about={t('leave.title')} hint={t('leave.body')}>
            <h3 className="text-body font-bold text-ink">{t('leave.title')}</h3>
          </WithHint>
        </div>
        <Button onClick={() => setLeaving(true)}>{t('leave.button')}</Button>
      </div>

      <ConfirmDialog
        open={leaving}
        onOpenChange={setLeaving}
        title={t('leave.confirmTitle')}
        description={t('leave.confirmBody')}
        confirmLabel={t('leave.button')}
        busy={leave.isPending}
        onConfirm={() =>
          leave.mutate(user.id, {
            onSuccess: () => void logout(),
            onError: (error) => notify(because(t('leave.failed'), error), { tone: 'danger' })
          })
        }
      />
    </Card>
  );
}
