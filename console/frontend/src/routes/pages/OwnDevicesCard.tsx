import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { apiGet, apiPut } from '../../services/apiClient';
import { because } from '../../services/because';
import { queryKeys } from '../../services/queries/keys';
import type { Organization, OwnDevicesChange } from '../../services/types';
import {
  Button,
  Card,
  CardHeader,
  Checkbox,
  ErrorState,
  ReloadFailed,
  FormField,
  Select,
  Skeleton,
  Unsaved,
  WithHint,
  useToast
} from '../../ui';
import { ImpactPanel, useImpact } from './acl/ImpactPanel';

type Mode = OwnDevicesChange['mode'];

interface View {
  mode: Mode;
  devices: {
    id: string;
    name: string;
    person: string;
    source: 'assigned' | 'declared' | 'signed-in';
    /** Carries the traffic of others: it is reached and reaches none. */
    forwards: boolean;
    confirmed: boolean;
  }[];
}

const KEY = [...queryKeys.acl, 'own-devices'] as const;

export const useOwnDevices = () =>
  useQuery({
    queryKey: KEY,
    queryFn: ({ signal }): Promise<View> => apiGet('/acl/own-devices', { signal })
  });

function Choices({ view, open }: { view: View; open: boolean }) {
  const { t } = useTranslation('settings');
  const client = useQueryClient();
  const { notify } = useToast();
  const [mode, setMode] = useState(view.mode);
  // Whoever is only signed in on a device may share it, so nobody is ticked for that alone.
  const [chosen, setChosen] = useState(
    () =>
      new Set(
        view.devices.filter((d) => (view.mode === 'off' ? d.source !== 'signed-in' : d.confirmed)).map((d) => d.id)
      )
  );
  const [close, setClose] = useState(false);

  const devices = mode === 'off' ? [] : view.devices.filter((d) => chosen.has(d.id)).map((d) => d.id);
  const before = view.mode === 'off' ? [] : view.devices.filter((d) => d.confirmed).map((d) => d.id);
  const change: OwnDevicesChange = { mode, devices, ...(close && mode !== 'off' ? { default_policy: 'deny' } : {}) };
  const changed = mode !== view.mode || 'default_policy' in change || devices.join() !== before.join();
  const impact = useImpact(changed ? change : null, '/acl/own-devices/impact');
  const save = useMutation<View, Error>({
    mutationFn: () => apiPut('/acl/own-devices', change),
    onSuccess: async (answer) => {
      notify(t('saved'), { tone: 'success' });
      await client.invalidateQueries({ queryKey: queryKeys.organizations });
      client.setQueryData(KEY, answer);
    }
  });

  return (
    <div className="space-y-4">
      <FormField label={t('own.title')} hideLabel>
        <Select
          value={mode}
          onValueChange={(value) => setMode(value as Mode)}
          options={(['off', 'person', 'admin'] as const).map((value) => ({ value, label: t(`own.mode.${value}`) }))}
        />
      </FormField>
      {mode !== 'off' && view.devices.length > 0 && (
        <fieldset>
          <legend className="mb-2 text-body font-medium text-content">
            <WithHint about={t('own.which')} hint={t('own.whichHint')}>
              {t('own.which')}
            </WithHint>
          </legend>
          <ul className="space-y-2">
            {view.devices.map((d) => (
              <li key={d.id}>
                <Checkbox
                  label={t('own.device', { name: d.name, person: d.person })}
                  hint={d.forwards ? t('own.forwards') : undefined}
                  checked={chosen.has(d.id)}
                  onChange={(event) => {
                    const next = new Set(chosen);
                    if (event.target.checked) next.add(d.id);
                    else next.delete(d.id);
                    setChosen(next);
                  }}
                />
              </li>
            ))}
          </ul>
        </fieldset>
      )}
      {mode !== 'off' && open && (
        <div className="space-y-3 rounded-control bg-warning-subtle p-3 text-body text-content">
          <p>{t('own.open')}</p>
          <Checkbox label={t('own.close')} checked={close} onChange={(event) => setClose(event.target.checked)} />
        </div>
      )}
      {changed && <ImpactPanel state={impact} />}
      {save.isError && (
        <p role="alert" className="text-body text-danger">
          {because(t('failed'), save.error)}
        </p>
      )}
      <Unsaved when={changed} what={t('own.title')} />
      <Button
        aria-label={`${t('btnSave')}: ${t('own.title')}`}
        disabled={!changed || impact.checking}
        loading={save.isPending}
        loadingLabel={t('saving')}
        onClick={() => save.mutate()}
      >
        {t('btnSave')}
      </Button>
    </div>
  );
}

/** Whether the devices of one person reach each other without a rule for each (ADR 0088). */
export function OwnDevicesCard({ organization }: { organization: Organization }) {
  const { t } = useTranslation('settings');
  const view = useOwnDevices();
  return (
    <Card>
      <CardHeader as="h2" title={t('own.title')} hint={t('own.hint')} />
      {view.isError && view.data && (
        <ReloadFailed title={t('own.loadError')} error={view.error} onRetry={() => void view.refetch()} />
      )}
      {view.isPending ? (
        <Skeleton lines={2} />
      ) : !view.data ? (
        <ErrorState title={t('own.loadError')} error={view.error} onRetry={() => void view.refetch()} />
      ) : (
        <Choices
          key={JSON.stringify(view.data)}
          view={view.data}
          open={(organization.default_policy ?? 'deny') === 'open'}
        />
      )}
    </Card>
  );
}
