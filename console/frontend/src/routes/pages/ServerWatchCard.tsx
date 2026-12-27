import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiError } from '../../services/apiClient';
import { because } from '../../services/because';
import { useRenameNode } from '../../services/queries/nodes';
import { useChangeServerWatch, useServerWatch, type ServerWatch } from '../../services/queries/serverWatch';
import { Button, Card, CardHeader, ConfirmDialog, FormField, Hint, Input, Select, isAboutPassword } from '../../ui';
import { useShell } from '../shell';
import { FormDialog, Refusal, useProof } from './FormDialog';
import { failure as nameFailure } from './nodes/DeviceNameCard';

function ChooseDialog({
  devices,
  codes,
  onClose
}: {
  devices: ServerWatch['devices'];
  codes: boolean;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation(['settings', 'nodes']);
  const choose = useChangeServerWatch<object>('PUT');
  const [id, setId] = useState(devices.length === 1 ? (devices[0]?.id ?? '') : '');
  const [name, setName] = useState(devices.length === 1 ? (devices[0]?.name ?? '') : '');
  const rename = useRenameNode();
  const device = devices.find((d) => d.id === id);
  const beside = device?.beside ?? [];
  const near = device?.beside_server === true;
  const pending = choose.isPending || rename.isPending;
  const failed = choose.error instanceof ApiError ? choose.error : null;
  const proof = useProof(choose.error, codes);

  const submit = async () => {
    if (!device) return;
    choose.reset();
    if (name.trim() !== device.name) {
      const renamed = await rename.mutateAsync({ id, name: name.trim() }).catch(() => null);
      if (!renamed) return;
    }
    choose.mutate({ node_id: id, ...proof.sent, ...(near && { anyway: true }) }, { onSuccess: onClose });
  };

  return (
    <FormDialog
      title={t('watch.title')}
      action={t(near ? 'watch.turnOnAnyway' : 'watch.turnOn')}
      busy={pending}
      ready={Boolean(id && name.trim())}
      onSubmit={submit}
      onClose={onClose}
    >
      <FormField label={t('watch.device')} hint={t('watch.deviceHint')} required>
        <Select
          value={id || undefined}
          onValueChange={(next) => {
            rename.reset();
            setId(next);
            setName(devices.find((d) => d.id === next)?.name ?? '');
          }}
          options={devices.map((d) => ({ value: d.id, label: d.name }))}
        />
      </FormField>
      {device && (
        <FormField
          label={t('watch.name')}
          hint={t('watch.nameHint')}
          error={rename.isError ? nameFailure(i18n.getFixedT(i18n.language, 'nodes'), rename.error) : null}
          required
        >
          <Input value={name} maxLength={64} autoComplete="off" onChange={(e) => setName(e.target.value)} />
        </FormField>
      )}
      {(near || beside.length > 0) && (
        <p role="status" className="border-l-2 border-warning pl-3 text-body text-content">
          {near ? t('watch.sameHouse') : t('watch.beside', { names: beside.join(', ') })}
        </p>
      )}
      {proof.fields}
      {choose.isError && !proof.told && (
        <Refusal>{failed?.code === 'cannot_watch' ? t('watch.cannot') : because(t('failed'), choose.error)}</Refusal>
      )}
    </FormDialog>
  );
}

/** A device elsewhere tells the administrators when this server does not answer (ADR 0085). For whoever runs the platform. */
export function ServerWatchCard({ codes }: { codes: boolean }) {
  const { t } = useTranslation('settings');
  const { data } = useServerWatch();
  const { openEnroll } = useShell();
  const turnOff = useChangeServerWatch<object>('DELETE');
  const tryIt = useChangeServerWatch('POST');
  const [open, setOpen] = useState<'choose' | 'end' | null>(null);
  // An older control plane has none.
  if (!data?.devices) return null;
  const { watch, devices, telegram, anybody_hears: heard } = data;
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
              <span className="block text-caption text-ink-muted">
                {t(`watch.state.${watch.state === 'stuck' && !heard ? 'idle' : watch.state}`)}
              </span>
            </p>
            <div className="flex gap-3">
              {watch.state === 'ready' && !telegram?.linked && (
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
                {t('watch.end', { name: watch.name ?? t('watch.device') })}
              </Button>
            </div>
          </div>
        )}
        {telegram && !telegram.in_use && (
          <p role="alert" className="border-l-2 border-warning pl-3">
            {t('watch.botRevoke', { name: telegram.username })}
          </p>
        )}
        {(!watch || watch.state === 'ended') &&
          (devices.length > 0 ? (
            <Button variant="primary" onClick={() => setOpen('choose')}>
              {t('watch.choose')}
            </Button>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <p className="mr-auto flex items-center gap-1.5">
                {t('watch.missing')}
                <Hint about={t('watch.missing')}>{t('watch.none')}</Hint>
              </p>
              <Button variant="primary" onClick={openEnroll}>
                {t('watch.addDevice')}
              </Button>
            </div>
          ))}
        {watch?.beside_server && (
          <div className="flex flex-wrap items-center gap-3">
            <p role="alert" className="mr-auto border-l-2 border-warning pl-3">
              {t('watch.sameHouse')}
            </p>
            <Button variant="primary" size="sm" onClick={devices.length > 0 ? () => setOpen('choose') : openEnroll}>
              {t(devices.length > 0 ? 'watch.choose' : 'watch.addDevice')}
            </Button>
          </div>
        )}
        {watch && !heard && (
          <p role="alert" className="border-l-2 border-warning pl-3">
            {t('watch.nobody')}
          </p>
        )}
        {refusal ? (
          <Refusal>{refusal}</Refusal>
        ) : (
          Boolean(trial?.sent) && <p role="status">{t(telegram?.linked ? 'watch.botTrialSent' : 'alerts.trialSent')}</p>
        )}
      </div>
      {open === 'choose' && <ChooseDialog devices={devices} codes={codes} onClose={() => setOpen(null)} />}
      <ConfirmDialog
        open={open === 'end'}
        onOpenChange={(next) => !next && !turnOff.isPending && setOpen(null)}
        title={t('watch.endTitle', { name: watch?.name ?? t('watch.device') })}
        description={`${t('watch.endBody')}${telegram ? ` ${t('watch.botRevoke', { name: telegram.username })}` : ''}`}
        confirmLabel={t('watch.endYes')}
        busy={turnOff.isPending}
        askPassword
        passwordError={turnOff.error}
        onConfirm={(password) => turnOff.mutate({ current_password: password }, { onSuccess: () => setOpen(null) })}
      >
        {turnOff.isError && !isAboutPassword(turnOff.error) && <Refusal>{because(t('failed'), turnOff.error)}</Refusal>}
      </ConfirmDialog>
    </Card>
  );
}
