import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useUpdateOrganizationSettings } from '../../services/queries/users';
import type { Organization } from '../../services/types';
import { Button, Card, CardHeader, FormField, Select, Switch } from '../../ui';

const LIFETIMES = [30, 90, 180, 365];
const NEVER = 'never';

/** Whether new devices wait for an administrator, and how long a silent device's key lasts. */
export function DeviceAdmissionCard({ organization }: { organization: Organization }) {
  const { t } = useTranslation('settings');
  const update = useUpdateOrganizationSettings(organization.id);
  const stored = organization.device_key_lifetime_days ?? null;
  const [approval, setApproval] = useState(organization.require_device_approval !== false);
  const [lifetime, setLifetime] = useState(stored ? String(stored) : NEVER);

  // An older control plane has no such settings.
  if (organization.require_device_approval === undefined) return null;
  const days = [...new Set([...LIFETIMES, ...(stored ? [stored] : [])])].sort((a, b) => a - b);

  return (
    <Card>
      <CardHeader as="h2" title={t('admission.title')} description={t('admission.description')} />
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          update.mutate({
            require_device_approval: approval,
            device_key_lifetime_days: lifetime === NEVER ? null : Number(lifetime)
          });
        }}
      >
        <FormField label={t('admission.approval')}>
          <Switch
            checked={approval}
            onCheckedChange={(next) => {
              setApproval(next);
              update.reset();
            }}
            description={t(approval ? 'admission.approvalOn' : 'admission.approvalOff')}
          />
        </FormField>
        <FormField label={t('admission.lifetime')} hint={t('admission.lifetimeHint')}>
          <Select
            value={lifetime}
            onValueChange={(next) => {
              if (!next) return;
              setLifetime(next);
              update.reset();
            }}
            options={[
              ...days.map((d) => ({ value: String(d), label: t('admission.days', { count: d }) })),
              { value: NEVER, label: t('admission.never') }
            ]}
          />
        </FormField>
        <Button type="submit" loading={update.isPending}>
          {t('btnSave')}
        </Button>
        {update.isSuccess && (
          <p role="status" className="text-body font-medium text-success">
            {t('saved')}
          </p>
        )}
        {update.isError && (
          <p role="alert" className="text-body text-danger">
            {t('failed')}
          </p>
        )}
      </form>
    </Card>
  );
}
