import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '../context/AuthContext';
import { formatDateTime } from '../i18n/format';
import { because } from '../services/because';
import { useCheckInOwnDms, useOwnDms, useSetOwnDms, useTurnOffOwnDms, type OwnSwitch } from '../services/queries/nuke';
import { useModuleOn } from '../services/queries/users';
import { canSee, effectiveRole } from '../services/roles';
import { DAY, daysOf, EveryField, Refused, Unheard } from '../routes/pages/nuke/switchParts';
import { Button } from '../ui/Button';
import { Card, CardHeader } from '../ui/Card';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { Dialog } from '../ui/Dialog';
import { OwnPasswordField } from '../ui/OwnPasswordField';
import { StatusBadge } from '../ui/StatusBadge';
import { Notice } from '../ui/Notice';

/** The switch of whoever is signed in: their account and devices are deleted when they stay away too long. */
export default function DeadManCard({ className }: { className?: string }) {
  const { t, i18n } = useTranslation(['access', 'nuke']);
  const { user } = useAuth();
  const on = useModuleOn(user?.organization_id, 'nuke');
  const { data, error } = useOwnDms(on);
  const off = useTurnOffOwnDms();
  const check = useCheckInOwnDms();
  const [setting, setSetting] = useState(false);
  const [ending, setEnding] = useState(false);
  const [done, setDone] = useState('');
  // Why the deletion would be refused today, as the server said when the switch was set.
  const [refusal, setRefusal] = useState('');
  if (!on || (!data && !error)) return null;
  const at = (time?: string | number) => (time ? formatDateTime(i18n.language, new Date(time).toISOString()) : '');

  return (
    <Card className={className}>
      <CardHeader
        as="h2"
        title={t('nuke:switch.title')}
        hint={t('dms.hint')}
        actions={
          data && (
            <StatusBadge
              status={data.configured ? 'warning' : 'not-measured'}
              label={t(data.configured ? 'nuke:switch.on' : 'nuke:switch.off')}
            />
          )
        }
      />
      {!data ? (
        <p role="alert" className="text-body text-danger">
          {because(t('nuke:switch.failed'), error)}
        </p>
      ) : (
        <div className="flex flex-col gap-4 text-body text-content">
          {data.ran_out_without_effect && <p className="text-danger">{t('nuke:switch.ranOut')}</p>}
          {data.configured && (
            <>
              <p className="font-medium">{t('dms.deadline', { date: at(data.next_deadline_at) })}</p>
              {data.reminder_heard === false && (
                <Unheard link={canSee('alerts', effectiveRole(user))}>{t('dms.unheard')}</Unheard>
              )}
              {refusal && <Notice>{t([`dms.${refusal}`, 'dms.refused'])}</Notice>}
            </>
          )}
          <p role="status" className="font-medium text-success empty:hidden">
            {done}
          </p>
          <Refused error={check.error} />
          <div className="flex flex-wrap gap-2">
            {data.configured && (
              <Button
                variant="primary"
                loading={check.isPending}
                onClick={() => {
                  setDone('');
                  check.mutate(undefined, { onSuccess: () => setDone(t('nuke:switch.confirmed')) });
                }}
              >
                {t('dms.checkIn')}
              </Button>
            )}
            <Button onClick={() => setSetting(true)}>
              {t(data.configured ? 'nuke:switch.change' : 'nuke:switch.turnOn')}
            </Button>
            {data.configured && <Button onClick={() => setEnding(true)}>{t('nuke:switch.turnOff')}</Button>}
          </div>
        </div>
      )}
      {setting && data && (
        <SetOwn
          now={data}
          onClose={() => setSetting(false)}
          onDone={(code) => {
            setSetting(false);
            setRefusal(code);
            setDone(t('emergency.saved'));
          }}
        />
      )}
      <ConfirmDialog
        open={ending}
        onOpenChange={(open) => {
          setEnding(open);
          off.reset();
        }}
        title={t('nuke:switch.offTitle')}
        description={t('nuke:switch.offBody')}
        confirmLabel={t('nuke:switch.turnOff')}
        askPassword
        passwordError={off.error}
        busy={off.isPending}
        onConfirm={(password) =>
          off.mutate(
            { current_password: password },
            {
              onSuccess: () => {
                setEnding(false);
                setDone(t('nuke:switch.offDone'));
              }
            }
          )
        }
      >
        <Refused error={off.error} />
      </ConfirmDialog>
    </Card>
  );
}

function SetOwn({ now, onClose, onDone }: { now: OwnSwitch; onClose: () => void; onDone: (refusal: string) => void }) {
  const { t } = useTranslation(['access', 'nuke', 'ui']);
  const set = useSetOwnDms();
  const [days, setDays] = useState(daysOf(now.heartbeat_interval_seconds));
  const [password, setPassword] = useState('');
  const form = 'set-own-switch';

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (set.isPending) return;
    const seconds = Number(days) * DAY;
    set.mutate(
      { current_password: password, heartbeat_interval_seconds: seconds },
      { onSuccess: (answer) => onDone(answer?.warning?.code ?? '') }
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('nuke:switch.title')}
      description={t('dms.loses')}
      footer={
        <>
          <Button onClick={onClose}>{t('ui:dialog.cancel')}</Button>
          <Button type="submit" form={form} variant="danger" loading={set.isPending}>
            {t(now.configured ? 'nuke:switch.change' : 'nuke:switch.turnOn')}
          </Button>
        </>
      }
    >
      <form id={form} className="flex flex-col gap-4" onSubmit={submit}>
        <EveryField value={days} onChange={setDays} />
        <OwnPasswordField value={password} onChange={setPassword} optional error={set.error} />
        <Refused error={set.error} />
      </form>
    </Dialog>
  );
}
