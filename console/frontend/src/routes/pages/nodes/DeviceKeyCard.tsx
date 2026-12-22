import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiError } from '../../../services/apiClient';
import { useSetKeyExpiry } from '../../../services/queries/nodes';
import type { MeshNode } from '../../../services/types';
import { Button, Card, CardHeader, CodeText, FormField, Select } from '../../../ui';

const LIFETIMES = [30, 90, 180, 365] as const;
const NEVER = 'never';

/** Until when the device's key is good, and how long it lasts without being heard from. */
export function DeviceKeyCard({ device, mayChange }: { device: MeshNode; mayChange: boolean }) {
  const { t, i18n } = useTranslation('nodes');
  const save = useSetKeyExpiry();
  const current = device.key_lifetime_days ?? null;
  const [picked, setPicked] = useState<string | null>(null);
  const value = picked ?? (current ? String(current) : device.key_expires_at ? '' : NEVER);

  // While a device is held, the card above shows the fingerprint and the decision comes first.
  if (device.admission_hold !== null) return null;
  const until = device.key_expires_at
    ? new Date(device.key_expires_at).toLocaleDateString(i18n.language, { dateStyle: 'long' })
    : null;
  const days = [...new Set([...LIFETIMES, ...(current ? [current] : [])])].sort((a, b) => a - b);
  const inUse = save.error instanceof ApiError && save.error.code === 'profile_gateway_in_use';

  return (
    <Card className="p-4">
      <CardHeader as="h2" title={t('key.title')} />
      <div className="mt-3 space-y-3 text-body">
        <p>
          {!until
            ? t('key.never')
            : device.key_auto_renew
              ? t('key.renews', { date: until })
              : t('key.fixed', { date: until })}
        </p>
        {device.key_fingerprint && (
          <div>
            <p className="text-caption text-ink-muted">{t('admission.fingerprint')}</p>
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
              disabled={picked === null || picked === (current ? String(current) : NEVER)}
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
        {save.isSuccess && (
          <p role="status" className="font-medium text-success">
            {t('key.saved')}
          </p>
        )}
        {save.isError && (
          <p role="alert" className="text-danger">
            {t(inUse ? 'key.gatewayInUse' : 'actionFailed')}
          </p>
        )}
      </div>
    </Card>
  );
}
