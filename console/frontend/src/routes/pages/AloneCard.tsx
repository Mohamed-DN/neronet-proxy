import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiError } from '../../services/apiClient';
import { because } from '../../services/because';
import { useUpdateOrganizationSettings } from '../../services/queries/users';
import type { Organization } from '../../services/types';
import { Button, Card, CardHeader, FormField, Input, Unsaved, useToast } from '../../ui';

const MIN_STALENESS_SECONDS = 60;

/** How long a device goes on with the last list when it cannot reach the server. */
export function AloneCard({ organization }: { organization: Organization }) {
  const { t } = useTranslation('settings');
  const { notify } = useToast();
  const update = useUpdateOrganizationSettings(organization.id);
  const stored = String(organization.max_netmap_staleness_seconds ?? '');
  const [staleness, setStaleness] = useState(stored);
  // Only when the stored number changes: an answer about something else must not undo what is being typed.
  useEffect(() => setStaleness(stored), [stored]);

  const value = Number(staleness);
  const invalid = staleness.trim() === '' || !Number.isInteger(value) || value < MIN_STALENESS_SECONDS;

  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (invalid) return;
    try {
      // The number alone: an old tab must not put back what somebody has since changed.
      await update.mutateAsync({ max_netmap_staleness_seconds: value });
      notify(t('saved'), { tone: 'success' });
    } catch (err) {
      const message = err instanceof ApiError && err.status === 403 ? t('forbidden') : because(t('failed'), err);
      notify(message, { tone: 'danger' });
    }
  };

  return (
    <Card>
      <CardHeader as="h2" title={t('alone.title')} hint={t('alone.hint')} />
      <form onSubmit={save} className="space-y-4">
        <FormField label={t('fieldStaleness')} error={staleness !== '' && invalid ? t('stalenessInvalid') : null}>
          <Input
            type="number"
            min={MIN_STALENESS_SECONDS}
            step={1}
            mono
            value={staleness}
            invalid={staleness !== '' && invalid}
            onChange={(e) => setStaleness(e.target.value)}
          />
        </FormField>
        <Unsaved when={staleness !== stored} what={t('fieldStaleness')} />
        <Button
          type="submit"
          aria-label={`${t('btnSave')}: ${t('fieldStaleness')}`}
          loading={update.isPending}
          loadingLabel={t('saving')}
          disabled={invalid || staleness === stored}
        >
          {t('btnSave')}
        </Button>
      </form>
    </Card>
  );
}
