import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiError } from '../../services/apiClient';
import { because } from '../../services/because';
import { useChangeServerWatch, useServerWatch, type ServerWatch } from '../../services/queries/serverWatch';
import {
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  Dialog,
  FormField,
  Input,
  OwnPasswordField,
  Select,
  isAboutPassword
} from '../../ui';

function ChooseDialog({
  devices,
  codes,
  onClose
}: {
  devices: ServerWatch['devices'];
  codes: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation(['settings', 'ui', 'access']);
  const formId = useId();
  const choose = useChangeServerWatch<object>('PUT');
  const [id, setId] = useState(devices.length === 1 ? (devices[0]?.id ?? '') : '');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const beside = devices.find((d) => d.id === id)?.beside ?? [];
  const failed = choose.error instanceof ApiError ? choose.error : null;
  const aboutCode = /^second_factor_(required|invalid)$/.test(failed?.code ?? '');
  const aboutPassword = isAboutPassword(choose.error);

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !choose.isPending && onClose()}
      title={t('watch.choose')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={choose.isPending}>
            {t('ui:dialog.cancel')}
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={choose.isPending} disabled={!id}>
            {t('watch.turnOn')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!id || choose.isPending) return;
          choose.mutate(
            {
              node_id: id,
              current_password: password,
              ...(code.trim() && { totp_code: code.replace(/\s+/g, '') })
            },
            { onSuccess: onClose }
          );
        }}
      >
        <FormField label={t('watch.device')} hint={t('watch.deviceHint')} required>
          <Select
            value={id || undefined}
            onValueChange={setId}
            options={devices.map((d) => ({ value: d.id, label: d.name }))}
          />
        </FormField>
        {beside.length > 0 && (
          <p role="status" className="border-l-2 border-warning pl-3 text-body text-content">
            {t('watch.beside', { names: beside.join(', ') })}
          </p>
        )}
        <OwnPasswordField optional value={password} onChange={setPassword} error={choose.error} />
        {(codes || aboutCode) && (
          <FormField label={t('access:member.code')} error={aboutCode ? t('access:app.wrongCode') : null} required>
            <Input
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </FormField>
        )}
        {choose.isError && !aboutPassword && !aboutCode && (
          <p role="alert" className="text-body text-danger">
            {failed?.code === 'cannot_watch' ? t('watch.cannot') : because(t('failed'), choose.error)}
          </p>
        )}
      </form>
    </Dialog>
  );
}

/** A device elsewhere tells the administrators when this server does not answer (ADR 0085). For whoever runs the platform. */
export function ServerWatchCard({ codes }: { codes: boolean }) {
  const { t } = useTranslation('settings');
  const { data } = useServerWatch();
  const turnOff = useChangeServerWatch<object>('DELETE');
  const tryIt = useChangeServerWatch('POST');
  const [open, setOpen] = useState<'choose' | 'end' | null>(null);
  // An older control plane has none.
  if (!data?.devices) return null;
  const { watch, devices, anybody_hears: heard } = data;
  const trial = watch?.trial;
  const nobody = tryIt.error instanceof ApiError && tryIt.error.code === 'nobody_to_tell';
  const refusal = tryIt.isError
    ? nobody
      ? t('watch.nobodyHere')
      : because(t('watch.trialFailed'), tryIt.error)
    : trial && !trial.waiting && !trial.sent && t('watch.trialFailed');

  return (
    <Card>
      <CardHeader
        as="h2"
        title={t('watch.title')}
        hint={
          <>
            <span className="block">{t('watch.hint')}</span>
            <span className="mt-1.5 block">{t('watch.privacy')}</span>
          </>
        }
      />
      <div className="space-y-4 text-body text-content">
        {watch && (
          <div className="flex flex-wrap items-center gap-3">
            <p className="mr-auto">
              <span className="font-medium">{watch.name}</span>
              <span className="block text-caption text-ink-muted">{t(`watch.state.${watch.state}`)}</span>
            </p>
            <div className="flex gap-3">
              {watch.state === 'ready' && (
                <Button
                  variant="secondary"
                  size="sm"
                  loading={tryIt.isPending || trial?.waiting}
                  onClick={() => tryIt.mutate()}
                >
                  {t('alerts.trial')}
                </Button>
              )}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  turnOff.reset();
                  setOpen('end');
                }}
              >
                {t('alerts.off')}
              </Button>
            </div>
          </div>
        )}
        {(!watch || watch.state === 'ended') &&
          (devices.length > 0 ? (
            <Button variant="primary" onClick={() => setOpen('choose')}>
              {t('watch.choose')}
            </Button>
          ) : (
            <p>{t('watch.none')}</p>
          ))}
        {watch && !heard && (
          <p role="alert" className="border-l-2 border-warning pl-3">
            {t('watch.nobody')}
          </p>
        )}
        {refusal ? (
          <p role="alert" className="text-danger">
            {refusal}
          </p>
        ) : (
          Boolean(trial?.sent) && <p role="status">{t('alerts.trialSent')}</p>
        )}
      </div>
      {open === 'choose' && <ChooseDialog devices={devices} codes={codes} onClose={() => setOpen(null)} />}
      <ConfirmDialog
        open={open === 'end'}
        onOpenChange={(next) => !next && !turnOff.isPending && setOpen(null)}
        title={t('watch.endTitle')}
        description={t('watch.endBody')}
        confirmLabel={t('alerts.off')}
        busy={turnOff.isPending}
        askPassword
        passwordError={turnOff.error}
        onConfirm={(password) => turnOff.mutate({ current_password: password }, { onSuccess: () => setOpen(null) })}
      >
        {turnOff.isError && !isAboutPassword(turnOff.error) && (
          <p role="alert" className="text-body text-danger">
            {because(t('failed'), turnOff.error)}
          </p>
        )}
      </ConfirmDialog>
    </Card>
  );
}
