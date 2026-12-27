import { useState } from 'react';
import { settingsPath } from '../settings/cards';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { formatDateTime } from '../../../i18n/format';
import { because, refusedSecret } from '../../../services/because';
import {
  useHeartbeatOwnerDms,
  useOwnerDmsStatus,
  useSetupOwnerDms,
  useTurnOffOwnerDms,
  type OwnerSwitch
} from '../../../services/queries';
import {
  Button,
  Card,
  CardHeader,
  Checkbox,
  ConfirmDialog,
  Dialog,
  FormField,
  Input,
  OwnPasswordField,
  Select,
  StatusBadge
} from '../../../ui';
import { isAboutPassword } from '../services/Refusal';

const DAY = 86_400;
const DAYS = [7, 14, 30, 90, 180, 365];

/** The switch that erases the whole server when nobody confirms in time that they are there (ADR 0081). */
export function PlatformSwitch() {
  const { t, i18n } = useTranslation('nuke');
  const { data } = useOwnerDmsStatus();
  const off = useTurnOffOwnerDms();
  const [setting, setSetting] = useState(false);
  const [ending, setEnding] = useState(false);
  const [done, setDone] = useState('');
  if (!data) return null;
  const at = (time?: string) => (time ? formatDateTime(i18n.language, time) : '');
  const erasing = data.status === 'triggered';
  return (
    <Card>
      <CardHeader
        title={t('switch.title')}
        hint={t('switch.hint')}
        actions={
          <StatusBadge
            status={erasing ? 'critical' : data.configured ? 'warning' : 'not-measured'}
            label={t(erasing ? 'switch.erasing' : data.configured ? 'switch.on' : 'switch.off')}
          />
        }
      />
      <div className="flex flex-col gap-4 text-body text-content">
        {data.ran_out_without_effect && <p className="text-danger">{t('switch.ranOut')}</p>}
        {data.configured && !erasing && (
          <>
            <div>
              <p className="font-medium">{t('switch.deadline', { deadline: at(data.next_deadline_at) })}</p>
              <p className="text-muted">{t('switch.setBy', { name: data.set_by, date: at(data.set_at) })}</p>
            </div>
            {data.reminder_heard === false && (
              <p className="border-l-2 border-warning pl-3">
                {t('switch.unheard')}{' '}
                <Link to={settingsPath('alerts')} className="underline underline-offset-4 focus-visible:outline-focus">
                  {t('switch.unheardAction')}
                </Link>
              </p>
            )}
            <CheckIn onDone={() => setDone(t('switch.confirmed'))} onTry={() => setDone('')} />
          </>
        )}
        <p role="status" className="font-medium text-success empty:hidden">
          {done}
        </p>
        {!erasing && (
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setSetting(true)}>{t(data.configured ? 'switch.change' : 'switch.turnOn')}</Button>
            {data.configured && <Button onClick={() => setEnding(true)}>{t('switch.turnOff')}</Button>}
          </div>
        )}
      </div>
      {setting && (
        <SetSwitch
          now={data}
          onClose={() => setSetting(false)}
          onDone={(days) => {
            setSetting(false);
            setDone(t('switch.saved', { deadline: at(new Date(Date.now() + days * DAY * 1000).toISOString()) }));
          }}
        />
      )}
      <ConfirmDialog
        open={ending}
        onOpenChange={(open) => {
          setEnding(open);
          off.reset();
        }}
        title={t('switch.offTitle')}
        description={t('switch.offBody')}
        confirmLabel={t('switch.turnOff')}
        askPassword
        passwordError={off.error}
        busy={off.isPending}
        onConfirm={(password) =>
          off.mutate(password, {
            onSuccess: () => {
              setEnding(false);
              setDone(t('switch.offDone'));
            }
          })
        }
      >
        <Refused error={off.error} />
      </ConfirmDialog>
    </Card>
  );
}

function Refused({ error }: { error: unknown }) {
  const { t } = useTranslation('nuke');
  if (!error || isAboutPassword(error)) return null;
  return (
    <p role="alert" className="text-body text-danger">
      {because(t('switch.failed'), error)}
    </p>
  );
}

function CheckIn({ onDone, onTry }: { onDone: () => void; onTry: () => void }) {
  const { t } = useTranslation('nuke');
  const confirm = useHeartbeatOwnerDms();
  const [phrase, setPhrase] = useState('');
  return (
    <form
      className="flex max-w-md flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        onTry();
        confirm.mutate(phrase, {
          onSuccess: () => {
            setPhrase('');
            onDone();
          }
        });
      }}
    >
      <FormField
        label={t('switch.passphrase')}
        error={
          confirm.error
            ? refusedSecret(confirm.error)
              ? t('switch.wrong')
              : because(t('switch.failed'), confirm.error)
            : null
        }
        required
      >
        <Input type="password" autoComplete="off" value={phrase} onChange={(event) => setPhrase(event.target.value)} />
      </FormField>
      <div>
        <Button type="submit" variant="primary" loading={confirm.isPending} disabled={!phrase}>
          {t('switch.confirm')}
        </Button>
      </div>
    </form>
  );
}

function SetSwitch({
  now,
  onClose,
  onDone
}: {
  now: OwnerSwitch;
  onClose: () => void;
  onDone: (days: number) => void;
}) {
  const { t } = useTranslation('nuke');
  const set = useSetupOwnerDms();
  const [phrase, setPhrase] = useState('');
  const [again, setAgain] = useState('');
  const [days, setDays] = useState(String(DAYS.find((count) => count * DAY === now.heartbeat_interval_seconds) ?? 30));
  const [webhook, setWebhook] = useState('');
  const [password, setPassword] = useState('');
  // A slip of the finger here would lock the person out of every confirmation.
  const differs = again !== '' && again !== phrase;
  const unheard = now.reminder_heard === false;
  const [knows, setKnows] = useState(false);
  const ready = phrase.trim() !== '' && again === phrase && (knows || !unheard);
  const form = 'set-platform-switch';
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('switch.title')}
      description={t('switch.loses')}
      footer={
        <>
          <Button onClick={onClose}>{t('dualAuth.requestModal.cancel')}</Button>
          <Button type="submit" form={form} variant="danger" loading={set.isPending} disabled={!ready}>
            {t('switch.turnOn')}
          </Button>
        </>
      }
    >
      <form
        id={form}
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!ready || set.isPending) return;
          set.mutate(
            {
              passphrase: phrase,
              heartbeat_interval_seconds: Number(days) * DAY,
              webhook_url: webhook.trim() || undefined,
              password
            },
            { onSuccess: () => onDone(Number(days)) }
          );
        }}
      >
        <p className="text-body text-content">{t('dms.emergencyModal.after')}</p>
        <FormField label={t('switch.every')}>
          <Select
            value={days}
            onValueChange={setDays}
            options={DAYS.map((count) => ({ value: String(count), label: t('switch.days', { count }) }))}
          />
        </FormField>
        <FormField label={t('switch.passphrase')} note={t('switch.keep')} required>
          <Input type="password" autoComplete="off" value={phrase} onChange={(e) => setPhrase(e.target.value)} />
        </FormField>
        <FormField label={t('switch.again')} error={differs ? t('switch.mismatch') : null} required>
          <Input type="password" autoComplete="off" value={again} onChange={(e) => setAgain(e.target.value)} />
        </FormField>
        <FormField
          label={t('switch.webhook')}
          hint={t('switch.webhookHint')}
          note={now.webhook_url_configured ? t('switch.webhookGone') : undefined}
        >
          <Input type="url" placeholder="https://" value={webhook} onChange={(e) => setWebhook(e.target.value)} />
        </FormField>
        {unheard && (
          <Checkbox
            label={t('switch.unheardTick')}
            checked={knows}
            onChange={(event) => setKnows(event.target.checked)}
          />
        )}
        <OwnPasswordField value={password} onChange={setPassword} optional error={set.error} />
        <Refused error={set.error} />
      </form>
    </Dialog>
  );
}
