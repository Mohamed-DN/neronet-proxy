import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router';

import { useAuth } from '../context/AuthContext';
import { formatDate } from '../i18n/format';
import { startConnecting, useDisconnectAccount, useSharedAccount } from '../services/queries/sharedSignIn';
import { effectiveRole } from '../services/roles';
import { sharedProblem } from '../services/sharedProblem';
import { leaveFor, readArrival, setArrival } from '../services/sharedSignIn';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card, CardHeader } from '../ui/Card';
import { useToast } from '../ui/Toast';
import { OwnPasswordField } from '../ui/OwnPasswordField';

const aboutPassword = (error: unknown) =>
  /^own_password_/.test((error as { code?: string } | null)?.code ?? '') ||
  (error as { status?: number } | null)?.status === 429;

/** One's own account and NeroID: connecting it, and taking the connection away again. */
export default function SharedAccountCard({ className }: { className?: string }) {
  const { t, i18n } = useTranslation(['signin', 'ui']);
  const { user, refreshUser } = useAuth();
  const { pathname } = useLocation();
  const { notify } = useToast();
  const account = useSharedAccount();
  const disconnect = useDisconnectAccount();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [leaving, setLeaving] = useState(false);
  const [failed, setFailed] = useState<unknown>(null);
  const [connected, setConnected] = useState<unknown>(() => readArrival().connected);
  const heading = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);

  // The browser has just come back from NeroID: what happened is said here, further down than the page begins.
  const arrived = connected !== undefined && account.isSuccess;
  useEffect(() => {
    if (!arrived) return;
    heading.current?.focus();
    // On a phone the list of devices above still grows and moves the card out of sight.
    if (readArrival().connected === 'done') notify(t('account.done'), { tone: 'success' });
    setArrival();
  }, [arrived, notify, t]);

  useEffect(() => {
    if (readArrival().toConnect) setArrival();
  }, []);

  // The button that opened it is gone, and what the step does stands above its field.
  useEffect(() => {
    if (open) form.current?.focus();
  }, [open]);

  useEffect(() => {
    const back = () => setLeaving(false);
    window.addEventListener('pageshow', back);
    return () => window.removeEventListener('pageshow', back);
  }, []);

  const data = account.data;
  if (!data || (!data.available && !data.connected)) return null;

  const role = effectiveRole(user);
  const keepsPassword = role === 'super-admin' || role === 'owner';

  const again = () => {
    setArrival();
    setConnected(undefined);
    setFailed(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    again();
    try {
      if (data.connected) {
        const { signed_out } = await disconnect.mutateAsync(password);
        setOpen(false);
        setPassword('');
        heading.current?.focus();
        // This session came through NeroID and has ended: the sign-in page follows.
        if (signed_out) await refreshUser().catch(() => undefined);
      } else {
        setLeaving(true);
        const { authUrl } = await startConnecting(password);
        leaveFor(authUrl, { purpose: 'connect', next: pathname });
      }
    } catch (error) {
      setLeaving(false);
      setFailed(error);
    }
  };

  const mode = data.connected ? 'disconnect' : 'connect';
  const cannot = !data.has_password ? 'noPassword' : !data.connected && data.this_session_is_shared ? 'local' : null;

  return (
    <Card className={className}>
      <div ref={heading} tabIndex={-1} className="focus-visible:shadow-none focus-visible:outline-none">
        <CardHeader
          as="h2"
          title={t('account.title')}
          description={
            data.connected
              ? !data.connected_at
                ? t('account.made')
                : t(data.may_use_password ? 'account.onBoth' : 'account.onOnly', {
                    date: formatDate(i18n.language, data.connected_at)
                  })
              : t('account.off', { host: data.host })
          }
          actions={data.connected ? <Badge tone="success">{t('account.connected')}</Badge> : null}
        />
        {connected !== undefined && connected !== 'done' && (
          <p role="alert" className="pb-4 text-body text-danger">
            {sharedProblem(connected, t('account.failed.connect'), t)}
          </p>
        )}
        {data.connected && data.host && (
          <p className="pb-4 text-body">
            <a className="underline" href={`https://${data.host}`}>
              {t('account.keys')}
            </a>
          </p>
        )}
      </div>

      {cannot ? (
        <p className="max-w-[70ch] text-body text-muted">{t(`account.${cannot}`)}</p>
      ) : !open ? (
        <Button onClick={() => setOpen(true)}>{t(`account.${mode}`)}</Button>
      ) : (
        <form
          ref={form}
          tabIndex={-1}
          aria-label={t(`account.${mode}`)}
          onSubmit={(event) => void submit(event)}
          className="max-w-md space-y-4 focus-visible:outline-focus"
        >
          <ul className="list-disc space-y-1.5 pl-5 text-body text-content">
            {data.connected ? (
              <>
                <li>{t('account.disconnectRole')}</li>
                <li>{t('account.disconnectSessions')}</li>
              </>
            ) : (
              <>
                <li>{t('account.asksWho')}</li>
                <li>{t(keepsPassword ? 'account.keepsPassword' : 'account.onlyNeroId')}</li>
                {!keepsPassword && <li>{t('account.roleFromThere')}</li>}
              </>
            )}
          </ul>
          <OwnPasswordField label={t('account.password')} value={password} onChange={setPassword} error={failed} />
          {failed !== null && !aboutPassword(failed) && (
            <p role="alert" className="text-body text-danger">
              {sharedProblem(failed, t(`account.failed.${mode}`), t)}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              variant={data.connected ? 'danger' : 'primary'}
              loading={leaving || disconnect.isPending}
              disabled={!password}
            >
              {t(data.connected ? 'account.disconnect' : 'account.goOn')}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                again();
                setPassword('');
                setOpen(false);
                heading.current?.focus();
              }}
            >
              {t('ui:dialog.cancel')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}
