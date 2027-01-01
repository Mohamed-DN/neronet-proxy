import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '../context/AuthContext';
import { formatDateTime } from '../i18n/format';
import { ApiError } from '../services/apiClient';
import { because } from '../services/because';
import {
  useCallOffOwnDeletion,
  useDeleteOwnAccount,
  useOwnDeletion,
  useSetOwnDeletion,
  type OwnDeletion
} from '../services/queries/nuke';
import { useModuleOn } from '../services/queries/users';
import { setArrival } from '../services/sharedSignIn';
import { Button } from '../ui/Button';
import { Card, CardHeader } from '../ui/Card';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { Dialog } from '../ui/Dialog';
import { FormField } from '../ui/FormField';
import { Input } from '../ui/Input';
import { isAboutPassword, OwnPasswordField } from '../ui/OwnPasswordField';
import { Select } from '../ui/Select';
import { StatusBadge } from '../ui/StatusBadge';

const REASONS = ['last_administrator', 'last_owner'];

/** A day as the date field writes it, in the time of this computer. */
const dayOf = (time: Date) =>
  [time.getFullYear(), time.getMonth() + 1, time.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
/** Counted from today, so that a day of 23 or 25 hours is one day too. */
const inDays = (count: number) => {
  const now = new Date();
  return dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() + count));
};

/** Deletes the account of whoever is signed in, at once or on a date they choose. */
export default function DeleteAccountCard({ className }: { className?: string }) {
  const { t, i18n } = useTranslation(['access', 'ui']);
  const { user } = useAuth();
  const on = useModuleOn(user?.organization_id, 'nuke');
  const { data, error } = useOwnDeletion(on);
  const callOff = useCallOffOwnDeletion();
  const [asking, setAsking] = useState(false);
  const [ending, setEnding] = useState(false);
  const [done, setDone] = useState('');
  if (!on || (!data && !error)) return null;
  const reason = data?.warning?.code;

  return (
    <Card className={className}>
      <CardHeader
        as="h2"
        title={t('deletion.title')}
        hint={t('deletion.hint')}
        actions={data?.active && <StatusBadge status="warning" label={t('deletion.set')} />}
      />
      {!data ? (
        <p role="alert" className="text-body text-danger">
          {because(t('deletion.failedRead'), error)}
        </p>
      ) : (
        <div className="flex flex-col gap-4 text-body text-content">
          {data.active && (
            <p className="font-medium">
              {t('deletion.on', { date: formatDateTime(i18n.language, data.scheduled_deletion_at ?? undefined) })}
            </p>
          )}
          {data.active && reason && (
            <p className="border-l-2 border-warning pl-3">{t([`dms.${reason}`, 'dms.refused'])}</p>
          )}
          <p role="status" className="font-medium text-success empty:hidden">
            {done}
          </p>
          <div className="flex flex-wrap gap-2">
            {data.active && (
              <Button
                variant="primary"
                onClick={() => {
                  setDone('');
                  setEnding(true);
                }}
              >
                {t('deletion.callOff')}
              </Button>
            )}
            <Button
              variant={data.active ? 'secondary' : 'danger'}
              onClick={() => {
                setDone('');
                setAsking(true);
              }}
            >
              {t(data.active ? 'deletion.change' : 'deletion.open')}
            </Button>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={ending}
        onOpenChange={(open) => {
          setEnding(open);
          callOff.reset();
        }}
        title={t('deletion.offTitle')}
        description={t('deletion.offBody')}
        confirmLabel={t('deletion.callOff')}
        cancelLabel={t('ui:dialog.close')}
        askPassword
        passwordError={callOff.error}
        busy={callOff.isPending}
        onConfirm={(password) =>
          callOff.mutate(
            { current_password: password },
            {
              onSuccess: () => {
                setEnding(false);
                setDone(t('deletion.calledOff'));
              }
            }
          )
        }
      >
        <p className="text-body text-content">{t('deletion.real')}</p>
        {callOff.error && !isAboutPassword(callOff.error) && (
          <p role="alert" className="text-body text-danger">
            {because(t('deletion.failedOff'), callOff.error)}
          </p>
        )}
      </ConfirmDialog>
      {asking && data && (
        <DeleteDialog
          now={data}
          onClose={() => setAsking(false)}
          onSaved={() => {
            setAsking(false);
            setDone(t('deletion.saved'));
          }}
        />
      )}
    </Card>
  );
}

function DeleteDialog({ now, onClose, onSaved }: { now: OwnDeletion; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation(['access', 'ui']);
  const { user, logout } = useAuth();
  const later = useSetOwnDeletion();
  const atOnce = useDeleteOwnAccount();
  const [when, setWhen] = useState('later');
  const [date, setDate] = useState(() =>
    now.scheduled_deletion_at ? dayOf(new Date(now.scheduled_deletion_at)) : inDays(30)
  );
  const [typed, setTyped] = useState('');
  const [password, setPassword] = useState('');
  const form = 'delete-own-account';
  const name = user?.username ?? '';
  const dated = when === 'later';
  const busy = later.isPending || atOnce.isPending;
  const error = dated ? later.error : atOnce.error;
  const ready = dated ? date >= inDays(1) : typed.trim() === name;
  const code = error instanceof ApiError ? error.code : null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || !ready) return;
    if (dated) {
      later.mutate(
        { current_password: password, scheduled_deletion_at: new Date(`${date}T00:00:00`).toISOString() },
        { onSuccess: onSaved }
      );
      return;
    }
    atOnce.mutate(
      { current_password: password },
      {
        onSuccess: () => {
          setArrival({ problem: 'account_deleted' });
          void logout();
        }
      }
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={t('deletion.title')}
      description={t('deletion.loses')}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            {t('ui:dialog.cancel')}
          </Button>
          <Button type="submit" form={form} variant="danger" loading={busy} disabled={!ready}>
            {t(dated ? 'deletion.submitDate' : 'deletion.submit')}
          </Button>
        </>
      }
    >
      <form id={form} className="flex flex-col gap-4" onSubmit={submit}>
        <FormField label={t('deletion.when')}>
          <Select
            value={when}
            onValueChange={setWhen}
            options={[
              { value: 'later', label: t('deletion.later') },
              { value: 'now', label: t('deletion.now') }
            ]}
          />
        </FormField>
        {dated ? (
          <FormField label={t('deletion.date')} hint={t('deletion.dateNote')}>
            <Input
              type="date"
              min={inDays(1)}
              value={date}
              onChange={(event) => setDate(event.target.value)}
              required
            />
          </FormField>
        ) : (
          <FormField label={t('deletion.confirm', { name })}>
            <Input value={typed} onChange={(event) => setTyped(event.target.value)} autoComplete="off" required />
          </FormField>
        )}
        {dated && <p className="text-body text-content">{t('deletion.real')}</p>}
        <OwnPasswordField value={password} onChange={setPassword} optional error={error} />
        {error && !isAboutPassword(error) && (
          <p role="alert" className="text-body text-danger">
            {code && REASONS.includes(code)
              ? t(`deletion.${code}`)
              : because(t(dated ? 'deletion.failedDate' : 'deletion.failed'), error)}
          </p>
        )}
      </form>
    </Dialog>
  );
}
