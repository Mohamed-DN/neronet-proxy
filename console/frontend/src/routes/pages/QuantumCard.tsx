import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { because } from '../../services/because';
import { useNodes } from '../../services/queries/nodes';
import { useUpdateOrganizationSettings } from '../../services/queries/users';
import type { Organization } from '../../services/types';
import { Card, CardHeader, ConfirmDialog, ErrorState, FormField, Skeleton, Switch } from '../../ui';

/** Which devices can combine X25519 with ML-KEM, and whether those that cannot stay out (ADR 0050). */
export function QuantumCard({ organization }: { organization: Organization }) {
  const { t } = useTranslation('settings');
  const nodes = useNodes();
  const update = useUpdateOrganizationSettings(organization.id);
  const [asking, setAsking] = useState(false);

  // An older control plane has no such setting.
  if (organization.require_hybrid === undefined) return null;
  const on = organization.require_hybrid;
  // Store apps speak plain WireGuard, whatever is chosen here.
  const ours = (nodes.data ?? []).filter(
    (n) => n.device_kind !== 'profile' && (!n.organization_id || n.organization_id === organization.id)
  );
  const without = ours.filter((n) => !n.hybrid_handshake).map((n) => n.name || n.id);
  const names = without.join(', ');

  return (
    <Card>
      <CardHeader as="h2" title={t('quantum.title')} description={t('quantum.body')} />
      {nodes.isLoading ? (
        <Skeleton lines={2} />
      ) : nodes.isError ? (
        <ErrorState title={t('quantum.loadError')} error={nodes.error} onRetry={() => nodes.refetch()} />
      ) : (
        <div className="space-y-4">
          {without.length > 0 ? (
            <p className="rounded-control bg-warning-subtle p-3 text-body text-content">
              {t(on ? 'quantum.out' : 'quantum.without', { names })}
            </p>
          ) : (
            <p className="text-body text-content">{t(ours.length > 0 ? 'quantum.all' : 'quantum.none')}</p>
          )}
          <FormField label={t('quantum.only')}>
            <Switch
              checked={on}
              disabled={update.isPending}
              onCheckedChange={(next) => {
                if (next && without.length > 0) setAsking(true);
                else update.mutate({ require_hybrid: next });
              }}
            />
          </FormField>
          {update.isError && (
            <p role="alert" className="text-body text-danger">
              {because(t('failed'), update.error)}
            </p>
          )}
        </div>
      )}
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t('quantum.askTitle')}
        description={t('quantum.askBody', { names })}
        confirmLabel={t('quantum.askYes')}
        tone="danger"
        busy={update.isPending}
        onConfirm={() => update.mutate({ require_hybrid: true }, { onSettled: () => setAsking(false) })}
      />
    </Card>
  );
}
