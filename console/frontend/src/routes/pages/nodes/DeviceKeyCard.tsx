import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiError } from '../../../services/apiClient';
import { because } from '../../../services/because';
import { formatDate } from '../../../i18n/format';
import { useRotateKey, useSetKeyExpiry } from '../../../services/queries/nodes';
import type { MeshNode } from '../../../services/types';
import { Button, Card, CardHeader, CodeText, ConfirmDialog, FormField, Select, Unsaved } from '../../../ui';
import { Hint, WithHint } from '../../../ui/Hint';

const LIFETIMES = [30, 90, 180, 365] as const;
const NEVER = 'never';

/** Until when the device's key is good, how long it lasts without being heard from, and a new one on request. */
export function DeviceKeyCard({ device, mayChange }: { device: MeshNode; mayChange: boolean }) {
  const { t, i18n } = useTranslation('nodes');
  const save = useSetKeyExpiry();
  const rotate = useRotateKey();
  const askedText = useRef<HTMLParagraphElement>(null);
  const justAsked = rotate.isSuccess && Boolean(device.key_rotation_requested);
  // The text takes the place of the button that was pressed, and with it the focus.
  useEffect(() => {
    if (!justAsked) return;
    const later = setTimeout(() => askedText.current?.focus());
    return () => clearTimeout(later);
  }, [justAsked]);
  const current = device.key_lifetime_days ?? null;
  const [picked, setPicked] = useState<string | null>(null);
  const value = picked ?? (current ? String(current) : device.key_expires_at ? '' : NEVER);

  const changed = picked !== null && picked !== (current ? String(current) : NEVER);

  // While a device is held, the card above shows the fingerprint and the decision comes first.
  if (device.admission_hold !== null) return null;
  const day = (at: string) => formatDate(i18n.language, at) ?? '';
  const until = device.key_expires_at ? day(device.key_expires_at) : null;
  const days = [...new Set([...LIFETIMES, ...(current ? [current] : [])])].sort((a, b) => a - b);
  const signed = rotate.error instanceof ApiError && rotate.error.code === 'signed_list_in_use';
  const inUse = save.error instanceof ApiError && save.error.code === 'profile_gateway_in_use';

  return (
    <Card>
      <CardHeader as="h2" title={t('key.title')} />
      <div className="mt-3 space-y-3 text-body">
        <p>
          {!until
            ? t('key.never')
            : device.key_auto_renew
              ? t('key.renews', { date: until })
              : t('key.fixed', { date: until })}
          {device.key_rotated_at && ` ${t('key.changed', { date: day(device.key_rotated_at) })}`}
        </p>
        {device.key_fingerprint && (
          <div>
            <p className="flex items-center gap-1 text-caption text-ink-muted">
              {t('admission.fingerprintTitle')}
              <Hint about={t('admission.fingerprintTitle')}>
                {t(device.device_kind === 'profile' ? 'admission.fingerprintApp' : 'admission.fingerprint')}
              </Hint>
            </p>
            <CodeText copyable className="flex-wrap">
              {device.key_fingerprint}
            </CodeText>
          </div>
        )}
        {mayChange && (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <FormField className="sm:w-64" label={t('key.lifetime')}>
              <Select
                value={value}
                onValueChange={(next) => {
                  if (!next) return;
                  setPicked(next);
                  save.reset();
                }}
                placeholder={t('key.choose')}
                options={[
                  ...days.map((d) => ({ value: String(d), label: t('key.days', { count: d }) })),
                  { value: NEVER, label: t('key.neverOption') }
                ]}
              />
            </FormField>
            <Button
              aria-label={`${t('key.save')}: ${t('key.title')}`}
              disabled={!changed}
              loading={save.isPending}
              onClick={() =>
                save.mutate(
                  { id: device.id, lifetimeDays: value === NEVER ? null : Number(value) },
                  { onSuccess: () => setPicked(null) }
                )
              }
            >
              {t('key.save')}
            </Button>
          </div>
        )}
        <Unsaved when={mayChange && changed} what={t('key.lifetime')} />
        {save.isSuccess && (
          <p role="status" className="font-medium text-success">
            {t('key.saved')}
          </p>
        )}
        {save.isError && (
          <p role="alert" className="text-danger">
            {inUse ? t('key.gatewayInUse') : because(t('actionFailed'), save.error)}
          </p>
        )}
        {mayChange && device.key_rotation_supported && (
          <div className="space-y-2 border-t border-border-subtle pt-3">
            {device.key_rotation_requested ? (
              <p ref={askedText} tabIndex={-1} role="status">
                {t('key.asked')}
              </p>
            ) : (
              <WithHint about={t('key.replace')} hint={t('key.replaceHint')}>
                <Button loading={rotate.isPending} onClick={() => rotate.mutate({ id: device.id })}>
                  {t('key.replace')}
                </Button>
              </WithHint>
            )}
            {rotate.isError && !signed && (
              <p role="alert" className="text-danger">
                {because(t('actionFailed'), rotate.error)}
              </p>
            )}
          </div>
        )}
        {mayChange && device.key_rotation_supported === false && device.profile_gateway_endpoint && (
          <p className="text-ink-muted">{t('key.gateway')}</p>
        )}
        <ConfirmDialog
          open={signed}
          onOpenChange={(open) => !open && rotate.reset()}
          title={t('key.signedTitle')}
          description={t('key.signedBody')}
          confirmLabel={t('key.signedConfirm')}
          onConfirm={() => rotate.mutate({ id: device.id, signAgain: true })}
        />
      </div>
    </Card>
  );
}
