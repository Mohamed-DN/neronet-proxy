import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { formatRelativeTime } from '../i18n/format';
import { apiDelete, apiGet, apiPut, ApiError } from '../services/apiClient';
import { because } from '../services/because';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { FormField } from '../ui/FormField';
import { WithHint } from '../ui/Hint';
import { Input } from '../ui/Input';
import { Row, RowList } from '../ui/RowList';
import { Switch } from '../ui/Switch';
import { useToast } from '../ui/Toast';

interface OwnDevice {
  id: string;
  name: string;
  added_at: string;
  added_from: string | null;
  on: boolean;
}

/** Null while the organisation does not want it. */
interface Answer {
  own_devices: { may_confirm: boolean; devices: OwnDevice[] } | null;
}

const KEY = ['devices', 'own'] as const;
const pathOf = (device: OwnDevice) => `/devices/${encodeURIComponent(device.id)}/own`;

function LetInDialog({ device, onClose }: { device: OwnDevice; onClose: () => void }) {
  const { t, i18n } = useTranslation(['portal', 'apps', 'ui']);
  const client = useQueryClient();
  const [recovery, setRecovery] = useState(false);
  const [code, setCode] = useState('');
  const letIn = useMutation<Answer, Error>({
    mutationFn: () => apiPut(pathOf(device), recovery ? { recovery_code: code.trim() } : { totp_code: code.trim() }),
    onSuccess: (answer) => {
      client.setQueryData(KEY, answer);
      onClose();
    }
  });
  const wrong = letIn.error instanceof ApiError && letIn.error.code === 'second_factor_invalid';
  const submit = (event: FormEvent) => {
    event.preventDefault();
    letIn.mutate();
  };
  const when = formatRelativeTime(i18n.language, device.added_at);

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('own.title', { name: device.name })}
      description={t('own.body')}
    >
      <form onSubmit={submit} className="space-y-4">
        <p className="text-body text-content">
          {t(device.added_from ? 'own.addedFrom' : 'own.added', { when, address: device.added_from })}
        </p>
        <FormField
          label={t(recovery ? 'apps:review.recovery' : 'apps:review.totp')}
          error={wrong ? t('own.wrongCode') : null}
          required
        >
          <Input
            value={code}
            onChange={(event) => setCode(event.target.value)}
            inputMode={recovery ? 'text' : 'numeric'}
            autoComplete="one-time-code"
            className="h-11"
          />
        </FormField>
        {letIn.isError && !wrong && (
          <p role="alert" className="text-body text-danger">
            {because(t('own.failed'), letIn.error)}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" loading={letIn.isPending} disabled={!code.trim()}>
            {t('own.confirm')}
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              setRecovery(!recovery);
              setCode('');
              letIn.reset();
            }}
          >
            {t(recovery ? 'apps:review.useAuthenticator' : 'apps:review.useRecovery')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * Which of a person's devices reach the others (ADR 0088). Every one that does is here, also one that an administrator
 * named as theirs, so that they can always take it back.
 */
export default function OwnDevices() {
  const { t } = useTranslation('portal');
  const client = useQueryClient();
  const { notify } = useToast();
  const [asking, setAsking] = useState<OwnDevice | null>(null);
  const { data } = useQuery({
    queryKey: KEY,
    queryFn: ({ signal }): Promise<Answer> => apiGet('/devices/own', { signal })
  });
  const takeOut = useMutation<Answer, Error, OwnDevice>({
    mutationFn: (device) => apiDelete(pathOf(device)),
    onSuccess: (answer) => client.setQueryData(KEY, answer),
    onError: (error) => notify(because(t('own.failed'), error), { tone: 'danger' })
  });

  const own = data?.own_devices;
  if (!own?.devices.length || (own.devices.length < 2 && !own.devices[0]!.on)) return null;
  const label = t('own.section');
  return (
    <section className="mt-10 space-y-3">
      <h2 className="text-heading font-semibold text-content">
        <WithHint about={label} hint={t('own.hint')}>
          {label}
        </WithHint>
      </h2>
      <RowList label={label}>
        {own.devices.map((device) => (
          <Row
            key={device.id}
            title={device.name}
            actions={
              <Switch
                label={t('own.reach', { name: device.name })}
                checked={device.on}
                disabled={takeOut.isPending || (!device.on && !own.may_confirm)}
                onCheckedChange={(on) => (on ? setAsking(device) : takeOut.mutate(device))}
              />
            }
          />
        ))}
      </RowList>
      {!own.may_confirm && own.devices.some((d) => !d.on) && (
        <p className="text-body text-content">{t('own.askAdministrator')}</p>
      )}
      {asking && <LetInDialog device={asking} onClose={() => setAsking(null)} />}
    </section>
  );
}
