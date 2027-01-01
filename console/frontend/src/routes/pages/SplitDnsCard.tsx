import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

import { ApiError } from '../../services/apiClient';
import { because } from '../../services/because';
import { useChooseSplitDns, useSplitDns, type SplitDevice } from '../../services/queries/splitDns';
import { canChooseGateway } from '../../services/roles';
import {
  Button,
  Card,
  CardHeader,
  ErrorState,
  FormField,
  Input,
  Skeleton,
  StatusBadge,
  Unsaved,
  type Status
} from '../../ui';
import { Names } from './NameFilterCard';
import { settingsPath } from './settings/cards';

const LOOKS: Record<string, Status> = { on: 'ok', loading: 'unknown', refused: 'critical' };
const noPort = (resolver: string | null) => (resolver ?? '').replace(/:53$/, '');

function Device({ device, mayChange }: { device: SplitDevice; mayChange: boolean }) {
  const { t } = useTranslation('settings');
  const choose = useChooseSplitDns(device.id);
  const stored = device.domains.join('\n');
  const [text, setText] = useState(stored);
  const [address, setAddress] = useState(noPort(device.resolver));
  const domains = text.split(/[\s,;]+/).filter(Boolean);
  const changed = domains.join('\n') !== stored || address.trim() !== noPort(device.resolver);
  const locked = !mayChange || !device.ready;
  const state = device.state ?? 'loading';

  const refusal = choose.error instanceof ApiError ? choose.error : null;
  const name = (refusal?.details as { domain?: string } | null)?.domain;
  const wrong =
    refusal?.code && ['not_a_domain', 'domain_in_use', 'domain_count'].includes(refusal.code)
      ? t(`split.${refusal.code}`, { name })
      : null;
  const wrongAddress = refusal?.code === 'not_a_home_address';
  const send = (body: { domains: string[]; resolver?: string }) =>
    choose.mutate(body, {
      onSuccess: (now) => {
        const kept = now.devices.find((d) => d.id === device.id);
        setText(kept?.domains.join('\n') ?? '');
        setAddress(noPort(kept?.resolver ?? null));
      }
    });

  return (
    <li className="space-y-3 py-4 first:pt-0">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="text-body font-semibold text-content">{device.name}</h3>
        {device.domains.length > 0 && (
          <StatusBadge
            status={device.online ? (LOOKS[state] ?? 'warning') : 'unknown'}
            label={device.online ? t(`split.states.${state}`) : t('filter.offline')}
          />
        )}
      </div>
      {device.in_use && (
        <p role="status" className="text-body text-danger">
          {t('split.domain_in_use', { name: device.in_use })}
        </p>
      )}
      {!device.ready && <p className="text-caption text-subtle">{t('filter.tooOld')}</p>}
      <form
        aria-label={device.name}
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          send({ domains, resolver: address });
        }}
      >
        <FormField label={t('split.domains')} hint={t('split.domainsHint')} error={wrong} className="max-w-md">
          <Names
            value={text}
            disabled={locked}
            onChange={(value) => {
              setText(value);
              choose.reset();
            }}
          />
        </FormField>
        <FormField
          label={t('filter.address')}
          hint={t('split.addressHint')}
          error={wrongAddress ? t('filter.wrongAddress') : null}
          className="max-w-md"
        >
          <Input
            mono
            value={address}
            disabled={locked}
            placeholder="192.168.7.5"
            autoComplete="off"
            onChange={(e) => {
              setAddress(e.target.value);
              choose.reset();
            }}
          />
        </FormField>
        <Unsaved when={changed} what={device.name} />
        {mayChange && (
          <div className="flex flex-wrap gap-3">
            <Button
              type="submit"
              variant="secondary"
              loading={choose.isPending && choose.variables?.resolver !== undefined}
              disabled={locked || !changed || domains.length === 0 || !address.trim()}
            >
              {t('split.save')}
            </Button>
            {device.domains.length > 0 && (
              <Button
                variant="ghost"
                loading={choose.isPending && choose.variables?.resolver === undefined}
                onClick={() => send({ domains: [] })}
              >
                {t('split.off')}
              </Button>
            )}
          </div>
        )}
      </form>
      {choose.isError && !wrong && !wrongAddress && (
        <p role="alert" className="text-body text-danger">
          {because(t('failed'), choose.error)}
        </p>
      )}
    </li>
  );
}

/** Which domains a gateway or an exit asks of a DNS server in its own home, and of nobody else. */
export function SplitDnsCard({ user }: { user: Parameters<typeof canChooseGateway>[0] }) {
  const { t } = useTranslation('settings');
  const navigate = useNavigate();
  const split = useSplitDns();

  return (
    <Card>
      <CardHeader
        as="h2"
        title={t('split.title')}
        hint={
          <>
            <span className="block">{t('split.body')}</span>
            <span className="mt-1.5 block">{t('split.limits')}</span>
          </>
        }
      />
      {split.isLoading ? (
        <Skeleton lines={3} />
      ) : !split.data ? (
        <ErrorState title={t('split.loadFailed')} error={split.error} onRetry={() => void split.refetch()} />
      ) : split.data.devices.length === 0 ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="mr-auto text-body text-content">{t('filter.noDevice')}</p>
          <Button variant="primary" onClick={() => void navigate(settingsPath('gateway'))}>
            {t('gateway.addTitle')}
          </Button>
        </div>
      ) : (
        <ul className="divide-y divide-border">
          {split.data.devices.map((d) => (
            <Device key={d.id} device={d} mayChange={canChooseGateway(user)} />
          ))}
        </ul>
      )}
    </Card>
  );
}
