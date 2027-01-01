import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

import { formatNumber } from '../../i18n/format';
import { ApiError } from '../../services/apiClient';
import { because } from '../../services/because';
import {
  useChangeLists,
  useChooseFilter,
  useNameFilter,
  type FilterDevice,
  type FilterMode,
  type NameFilterData,
  type NameListId
} from '../../services/queries/nameFilter';
import { canChooseGateway } from '../../services/roles';
import {
  Button,
  Card,
  CardHeader,
  Checkbox,
  ErrorState,
  FormField,
  Input,
  Select,
  Skeleton,
  StatusBadge,
  Unsaved,
  useField,
  type Status
} from '../../ui';
import { Hint } from '../../ui/Hint';
import { settingsPath } from './settings/cards';

const MODES: FilterMode[] = ['none', 'lists', 'own'];
const LOOKS: Record<string, Status> = { on: 'ok', loading: 'waiting', refused: 'critical' };

/** How the filter of one device is doing, as the device says it. */
function State({ device, nothing }: { device: FilterDevice; nothing: boolean }) {
  const { t, i18n } = useTranslation('settings');
  if (device.mode === 'none') return null;
  if (nothing && device.mode === 'lists') return <StatusBadge status="warning" label={t('filter.nothing')} />;
  if (!device.online) return <StatusBadge status="unknown" label={t('filter.offline')} />;
  const state = device.state ?? 'loading';
  const own = device.mode === 'own' && (state === 'on' || state === 'loading') ? 'own_' : '';
  return (
    <StatusBadge
      status={LOOKS[state] ?? 'warning'}
      label={t(`filter.states.${own}${state}`, { names: formatNumber(i18n.language, device.entries) })}
    />
  );
}

function Device({ device, nothing, mayChange }: { device: FilterDevice; nothing: boolean; mayChange: boolean }) {
  const { t } = useTranslation('settings');
  const choose = useChooseFilter(device.id);
  // `own` needs an address first: until then the choice is only on the page.
  const [writes, setWrites] = useState(false);
  const [address, setAddress] = useState((device.resolver ?? '').replace(/:53$/, ''));
  const mode = writes ? 'own' : device.mode;
  const wrongAddress = choose.error instanceof ApiError && choose.error.code === 'not_a_home_address';

  return (
    <li className="space-y-3 py-4 first:pt-0">
      <FormField label={device.name} className="max-w-md">
        <Select
          value={mode}
          disabled={!mayChange || !device.ready || choose.isPending}
          onValueChange={(value) => {
            setWrites(value === 'own');
            if (value !== 'own' && value !== device.mode) choose.mutate({ mode: value as FilterMode });
          }}
          options={MODES.map((value) => ({ value, label: t(`filter.modes.${value}`) }))}
        />
      </FormField>
      {!writes && <State device={device} nothing={nothing} />}
      {!device.ready && <p className="text-caption text-subtle">{t('filter.tooOld')}</p>}
      {mode === 'own' && mayChange && (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            choose.mutate({ mode: 'own', resolver: address }, { onSuccess: () => setWrites(false) });
          }}
        >
          <FormField
            label={t('filter.address')}
            hint={t('filter.addressHint')}
            error={wrongAddress ? t('filter.wrongAddress') : null}
            className="max-w-md"
          >
            <Input
              mono
              value={address}
              placeholder="192.168.7.5"
              autoComplete="off"
              onChange={(e) => {
                setAddress(e.target.value);
                choose.reset();
              }}
            />
          </FormField>
          <Unsaved
            when={writes ? address.trim() !== '' : address !== (device.resolver ?? '').replace(/:53$/, '')}
            what={t('filter.address')}
          />
          <Button type="submit" variant="secondary" loading={choose.isPending} disabled={!address.trim()}>
            {t('filter.use')}
          </Button>
        </form>
      )}
      {choose.isError && !wrongAddress && (
        <p role="alert" className="text-body text-danger">
          {because(t('failed'), choose.error)}
        </p>
      )}
    </li>
  );
}

/** Domains, one on each line. */
export function Names({
  value,
  disabled,
  onChange
}: {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const field = useField();
  return (
    <textarea
      id={field?.controlId}
      aria-describedby={field?.describedBy}
      aria-invalid={field?.invalid || undefined}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      rows={4}
      spellCheck={false}
      autoCapitalize="none"
      className="w-full rounded-control border border-border-strong bg-surface-raised p-3 font-mono text-caption text-content focus-visible:outline-focus"
    />
  );
}

function Lists({ data, mayChange }: { data: NameFilterData; mayChange: boolean }) {
  const { t } = useTranslation('settings');
  const change = useChangeLists();
  const stored = data.exceptions.join('\n');
  const [text, setText] = useState(stored);
  const on = new Set<NameListId>(data.lists.filter((l) => l.on).map((l) => l.id));
  const names = text.split(/[\s,;]+/).filter(Boolean);
  const wrongName = change.error instanceof ApiError && change.error.code === 'not_a_name';

  const tick = (id: NameListId, checked: boolean) => {
    const next = new Set(on);
    // The strict list has what the usual one has, and more: a device needs only one of the two.
    if (id !== 'danger') next.delete('ads');
    next.delete(id === 'danger' ? id : 'ads_strict');
    if (checked) next.add(id);
    else if (id === 'ads_strict') next.add('ads');
    change.mutate({ lists: [...next] });
  };
  const box = (id: NameListId, checked: boolean) => (
    <Checkbox
      label={t(`filter.lists.${id}`)}
      checked={checked}
      disabled={!mayChange || change.isPending}
      onChange={(e) => tick(id, e.target.checked)}
    />
  );

  return (
    <div className="space-y-4 border-t border-border pt-4">
      <fieldset className="space-y-2">
        <legend className="flex items-center gap-1 pb-2 text-label font-semibold text-content">
          {t('filter.what')}
          <Hint about={t('filter.what')}>{t('filter.source')}</Hint>
        </legend>
        {box('ads', on.has('ads') || on.has('ads_strict'))}
        {(on.has('ads') || on.has('ads_strict')) && (
          <div className="pl-6">{box('ads_strict', on.has('ads_strict'))}</div>
        )}
        {box('danger', on.has('danger'))}
      </fieldset>
      {data.lists.some((l) => l.on && l.failing) && (
        <p className="text-body text-warning">{t('filter.listsFailing')}</p>
      )}
      <p className="text-caption">
        <a
          href="https://github.com/hagezi/dns-blocklists"
          target="_blank"
          rel="noreferrer"
          className="text-accent underline underline-offset-2"
        >
          {t('filter.sourceLink')}
        </a>
      </p>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          change.mutate({ exceptions: names }, { onSuccess: (now) => setText(now.exceptions.join('\n')) });
        }}
      >
        <FormField
          label={t('filter.exceptions')}
          hint={t('filter.exceptionsHint')}
          error={wrongName ? t('filter.wrongName') : null}
        >
          <Names
            value={text}
            disabled={!mayChange}
            onChange={(value) => {
              setText(value);
              change.reset();
            }}
          />
        </FormField>
        <Unsaved when={names.join('\n') !== stored} what={t('filter.exceptions')} />
        {mayChange && (
          <Button
            type="submit"
            variant="secondary"
            loading={change.isPending && change.variables?.exceptions !== undefined}
            disabled={names.join('\n') === stored}
          >
            {t('filter.saveExceptions')}
          </Button>
        )}
      </form>
      {change.isError && !wrongName && (
        <p role="alert" className="text-body text-danger">
          {because(t('failed'), change.error)}
        </p>
      )}
    </div>
  );
}

/** Names of trackers and dangerous sites that the gateways and the exits do not answer, or the filter the home has already. */
export function NameFilterCard({ user }: { user: Parameters<typeof canChooseGateway>[0] }) {
  const { t } = useTranslation('settings');
  const navigate = useNavigate();
  const filter = useNameFilter();
  const mayChange = canChooseGateway(user);

  return (
    <Card>
      <CardHeader
        as="h2"
        title={t('filter.title')}
        hint={
          <>
            <span className="block">{t('filter.body')}</span>
            <span className="mt-1.5 block">{t('filter.limits')}</span>
          </>
        }
      />
      {filter.isLoading ? (
        <Skeleton lines={3} />
      ) : !filter.data ? (
        <ErrorState title={t('filter.loadFailed')} error={filter.error} onRetry={() => void filter.refetch()} />
      ) : filter.data.devices.length === 0 ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="mr-auto text-body text-content">{t('filter.noDevice')}</p>
          <Button variant="primary" onClick={() => void navigate(settingsPath('gateway'))}>
            {t('gateway.addTitle')}
          </Button>
        </div>
      ) : (
        <div className="space-y-4">
          <ul className="divide-y divide-border">
            {filter.data.devices.map((d) => (
              <Device key={d.id} device={d} nothing={!filter.data.lists.some((l) => l.on)} mayChange={mayChange} />
            ))}
          </ul>
          {filter.data.devices.some((d) => d.mode === 'lists') && <Lists data={filter.data} mayChange={mayChange} />}
        </div>
      )}
    </Card>
  );
}
