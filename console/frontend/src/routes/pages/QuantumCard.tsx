import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { because } from '../../services/because';
import { ApiError } from '../../services/apiClient';
import { useHybridDevices, useUpdateOrganizationSettings } from '../../services/queries/users';
import type { Organization } from '../../services/types';
import { Card, CardHeader, ConfirmDialog, ErrorState, FormField, Skeleton, Switch } from '../../ui';

/** As many names as one line of a question can hold. */
const SHOWN = 12;

/** Which devices can combine X25519 with ML-KEM, and whether those that cannot stay out (ADR 0050). */
export function QuantumCard({ organization }: { organization: Organization }) {
  const { t } = useTranslation('settings');
  const devices = useHybridDevices(organization.id, organization.require_hybrid !== undefined);
  const update = useUpdateOrganizationSettings(organization.id);
  const [asking, setAsking] = useState(false);

  // An older control plane has no such setting.
  if (organization.require_hybrid === undefined) return null;
  const on = organization.require_hybrid;
  const without = devices.data?.without ?? [];
  // Somebody who may not know of every device is always asked: the server does not say whether there are more.
  const others = devices.data?.others ?? false;
  const list = (all: typeof without) =>
    all.length > SHOWN
      ? t('quantum.more', {
          names: all
            .slice(0, SHOWN)
            .map((d) => d.name)
            .join(', '),
          count: all.length - SHOWN
        })
      : all.map((d) => d.name).join(', ');
  const names = list(without);
  const gateways = without.filter((d) => d.phones);
  const phones = gateways.length > 0 ? t('quantum.phones', { names: list(gateways) }) : null;
  // A device may have come since the list was read: the server refuses, and the question comes with the new list.
  const refused = (error: unknown) => {
    if (error instanceof ApiError && error.code === 'devices_left_out') devices.refetch().then(() => setAsking(true));
  };

  return (
    <Card>
      <CardHeader as="h2" title={t('quantum.title')} hint={t('quantum.body')} />
      {devices.isLoading ? (
        <Skeleton lines={2} />
      ) : devices.isError ? (
        <ErrorState title={t('quantum.loadError')} error={devices.error} onRetry={() => devices.refetch()} />
      ) : (
        <div className="space-y-4">
          {without.length > 0 ? (
            <div className="rounded-control bg-warning-subtle p-3 text-body text-content">
              <details>
                <summary className="cursor-pointer">
                  {t(on ? 'quantum.out' : 'quantum.without', { count: without.length })}
                </summary>
                <ul className="mt-2 list-disc pl-5">
                  {without.map((d, i) => (
                    <li key={i}>{d.name}</li>
                  ))}
                </ul>
              </details>
              {on && phones && <p className="mt-2">{phones}</p>}
            </div>
          ) : (
            <p className="text-body text-content">
              {t(others ? 'quantum.allSeen' : (devices.data?.devices ?? 0) > 0 ? 'quantum.all' : 'quantum.none')}
            </p>
          )}
          <FormField label={t('quantum.only')}>
            <Switch
              checked={on}
              disabled={update.isPending}
              onCheckedChange={(next) => {
                if (next && (without.length > 0 || others)) setAsking(true);
                else update.mutate({ require_hybrid: next }, { onError: refused });
              }}
            />
          </FormField>
          {update.isError && !asking && (
            <p role="alert" className="text-body text-danger">
              {because(t('failed'), update.error)}
            </p>
          )}
        </div>
      )}
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t(without.length > 0 ? 'quantum.askTitle' : 'quantum.askTitleOthers')}
        description={[without.length > 0 && t('quantum.askBody', { names }), phones, others && t('quantum.others')]
          .filter(Boolean)
          .join(' ')}
        confirmLabel={t(without.length > 0 ? 'quantum.askYes' : 'quantum.askYesOthers')}
        tone="danger"
        busy={update.isPending}
        onConfirm={() =>
          update.mutate(
            { require_hybrid: true, leave_out: devices.data?.seen },
            { onSettled: () => setAsking(false), onError: refused }
          )
        }
      />
    </Card>
  );
}
