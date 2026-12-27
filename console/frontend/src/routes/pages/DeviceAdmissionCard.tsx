import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { because } from '../../services/because';
import { useUpdateOrganizationSettings } from '../../services/queries/users';
import type { Organization } from '../../services/types';
import { Button, Card, CardHeader, FormField, Select, Switch, Unsaved } from '../../ui';

const LIFETIMES = [30, 90, 180, 365];
const NEVER = 'never';

/** Whether new devices wait for an administrator, how long a silent device's key lasts, and how often keys change. */
export function DeviceAdmissionCard({ organization }: { organization: Organization }) {
  const { t } = useTranslation('settings');
  const update = useUpdateOrganizationSettings(organization.id);
  const stored = organization.device_key_lifetime_days ?? null;
  const [approval, setApproval] = useState(organization.require_device_approval !== false);
  const [lifetime, setLifetime] = useState(stored ? String(stored) : NEVER);

  const storedRotation = organization.device_key_rotation_days ?? null;
  const [rotation, setRotation] = useState(storedRotation ? String(storedRotation) : NEVER);

  // An older control plane has no such settings.
  if (organization.require_device_approval === undefined) return null;
  const choices = (current: number | null) => [
    ...[...new Set([...LIFETIMES, ...(current ? [current] : [])])]
      .sort((a, b) => a - b)
      .map((d) => ({ value: String(d), label: t('admission.days', { count: d }) })),
    { value: NEVER, label: t('admission.never') }
  ];

  const changed = [
    approval !== organization.require_device_approval && t('admission.approval'),
    lifetime !== (stored ? String(stored) : NEVER) && t('admission.lifetime'),
    rotation !== (storedRotation ? String(storedRotation) : NEVER) && t('admission.rotation')
  ].filter(Boolean);

  return (
    <Card>
      <CardHeader as="h2" title={t('admission.title')} hint={t('admission.description')} />
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          update.mutate({
            require_device_approval: approval,
            device_key_lifetime_days: lifetime === NEVER ? null : Number(lifetime),
            // Only when it changed: saving it starts the count again on the server.
            ...(rotation !== (storedRotation ? String(storedRotation) : NEVER)
              ? { device_key_rotation_days: rotation === NEVER ? null : Number(rotation) }
              : {})
          });
        }}
      >
        <Switch
          label={t('admission.approval')}
          checked={approval}
          onCheckedChange={(next) => {
            setApproval(next);
            update.reset();
          }}
          hint={t('admission.approvalOn')}
          description={approval ? undefined : t('admission.approvalOff')}
        />
        <FormField label={t('admission.lifetime')} hint={t('admission.lifetimeHint')}>
          <Select
            value={lifetime}
            onValueChange={(next) => {
              if (!next) return;
              setLifetime(next);
              update.reset();
            }}
            options={choices(stored)}
          />
        </FormField>
        {organization.device_key_rotation_days !== undefined && (
          <FormField label={t('admission.rotation')} hint={t('admission.rotationHint')}>
            <Select
              value={rotation}
              onValueChange={(next) => {
                if (!next) return;
                setRotation(next);
                update.reset();
              }}
              options={choices(storedRotation)}
            />
          </FormField>
        )}
        <Unsaved when={changed.length > 0} what={changed.join(', ')} />
        <Button
          type="submit"
          aria-label={`${t('btnSave')}: ${t('admission.title')}`}
          disabled={changed.length === 0}
          loading={update.isPending}
        >
          {t('btnSave')}
        </Button>
        {update.isSuccess && (
          <p role="status" className="text-body font-medium text-success">
            {t('saved')}
          </p>
        )}
        {update.isError && (
          <p role="alert" className="text-body text-danger">
            {because(t('failed'), update.error)}
          </p>
        )}
      </form>
    </Card>
  );
}
