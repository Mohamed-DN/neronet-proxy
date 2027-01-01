import { useId, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { formatDateTime } from '../../../i18n/format';
import type { Hours } from '../../../i18n/hours';
import { deviceStatus } from '../../../portal/deviceStatus';
import { useAclRules } from '../../../services/queries/acl';
import { useNodes } from '../../../services/queries/nodes';
import { useAssignDevice, usePersonBefore, type OpenRequest } from '../../../services/queries/openRequests';
import {
  useCreateService,
  useGiveAccess,
  useServices,
  useWithdrawAccess,
  type NetworkService
} from '../../../services/queries/services';
import type { MeshNode } from '../../../services/types';
import { Button, CodeText, Dialog, ErrorState, FormField, Input, Select, Skeleton } from '../../../ui';
import { deviceName, pickableDevices } from '../acl/ruleModel';
import { ROUTES, reachPath } from '../../paths';
import { accessOf, type AccessChoice } from './AccessFields';
import { HoursFields } from './HoursFields';
import { Refusal } from './Refusal';
import { troubleOf } from './accessTrouble';
import { lanAddressOf, waysTo } from './lanAddress';
import { LENGTH_KEYS, type Length } from './serviceModel';

const NEW = 'new';
const MANAGES = ['super-admin', 'owner', 'admin', 'network_admin'];
/** Where one machine often answers for many sites: an access is to a port, so it would be to all of them. */
const SHARED_PORTS = [80, 443];

export interface GrantDialogProps {
  person: { id: string; username: string };
  /** What they asked for in their own words: the access given here answers it. */
  request?: OpenRequest;
  onClose: () => void;
}

function Notice({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-control bg-warning-subtle p-3 text-body text-content">
      <TriangleAlert aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
      <div className="min-w-0 space-y-2 break-words">
        <div>{children}</div>
        {action}
      </div>
    </div>
  );
}

const LINK = 'font-medium underline underline-offset-2 focus-visible:outline-focus';

/**
 * One person gets one thing, until when, with everything that would still keep it closed and the way to put it right
 * (ADR 0053). What they may do inside a program is not said here: NeroNet does not decide it.
 */
export default function GrantDialog({ person, request, onClose }: GrantDialogProps) {
  const { t, i18n } = useTranslation(['services', 'glossary']);
  const formId = useId();
  const who = person.username;
  const services = useServices();
  const nodes = useNodes();
  const before = usePersonBefore(person.id);
  const rules = useAclRules();
  const give = useGiveAccess();
  const create = useCreateService();
  const withdraw = useWithdrawAccess();
  const assign = useAssignDevice();

  const [chosen, setChosen] = useState('');
  const [address, setAddress] = useState('');
  const [name, setName] = useState(request?.wanted.slice(0, 64) ?? '');
  const [through, setThrough] = useState('');
  const [length, setLength] = useState<AccessChoice['length']>('week');
  const [hours, setHours] = useState<Hours | null>(null);
  const [done, setDone] = useState<{ id: string; name: string } | null>(null);

  const list = services.data ?? [];
  const devices = nodes.data ?? [];
  const isOn = (node: MeshNode) => deviceStatus(node, Date.now()) === 'connected';
  const mine = (service: NetworkService) => service.access.find((a) => a.subject === 'user' && a.user_id === person.id);
  const has = list.flatMap((service) =>
    service.access
      .filter(
        (a) =>
          a.subject === 'everyone' ||
          (a.subject === 'user' && a.user_id === person.id) ||
          (a.subject === 'group' && before.data?.groups.includes(a.group_id ?? ''))
      )
      .map((access) => ({ service, access }))
  );
  const offered = list.filter((service) => !mine(service));

  const isNew = chosen === NEW || (services.isSuccess && offered.length === 0);
  const asked = address.trim() ? lanAddressOf(address) : null;
  const place = asked && typeof asked === 'object' ? asked : null;
  const same = place && list.find((s) => s.lan_host === place.host && s.lan_port === place.port);
  const ways = place ? waysTo(pickableDevices(devices), place.host, isOn) : [];
  const way = ways.find((n) => n.id === through) ?? ways[0];
  const service = offered.find((s) => s.id === chosen);
  const host = isNew ? way : devices.find((n) => n.id === service?.node_id);
  const thing = isNew ? name.trim() : (service?.name ?? '');

  const access = accessOf({ who: `user:${person.id}`, length, hours });
  const ready = Boolean(access && (isNew ? place && !same && way && thing : service));
  const saving = give.isPending || create.isPending;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!ready || !access || saving) return;
    const grant = { ...access, ...(request && { answers: request.id }) };
    try {
      if (isNew && place && way) {
        const made = (await create.mutateAsync({
          node_id: way.id,
          name: thing,
          description: '',
          kind: place.kind,
          protocol: 'TCP',
          requestable: false,
          lan_host: place.host,
          lan_port: place.port,
          home_address: false,
          access: [grant]
        })) as { service: { id: string } };
        setDone({ id: made.service.id, name: thing });
      } else if (service) {
        await give.mutateAsync({ service: service.id, ...grant });
        setDone({ id: service.id, name: service.name });
      }
    } catch {
      // The dialog stays open and says why.
    }
  };

  const choose = (next: string) => {
    give.reset();
    create.reset();
    setChosen(next);
  };

  // What was just given and a rule still keeps shut: the list read again after it says so.
  const given = list.find((s) => s.id === done?.id);
  const grantNow = given && mine(given);
  const shut = grantNow && grantNow.devices > 0 ? troubleOf(t, grantNow) : null;

  const { person: role, devices: own = [], nobodys = [] } = before.data ?? {};
  const held = own.length > 0 && own.every((d) => d.held) ? own[0] : null;

  /** What of the person's would keep it closed, or open more than was meant. */
  const notices = before.data && (
    <div className="space-y-2">
      {role && MANAGES.includes(role.role) && (
        <Notice>{t('grant.manages', { who, role: t(`roles.${role.role}.term`, { ns: 'glossary' }) })}</Notice>
      )}
      {own.length === 0 && nobodys.length === 0 && (
        <Notice>
          <span className="font-medium">{t('grant.noDevice', { who })}</span>. {t('grant.noDeviceBody')}
        </Notice>
      )}
      {own.length === 0 && nobodys.length > 0 && (
        <Notice
          action={nobodys.map((device) => (
            <Button
              key={device.id}
              size="sm"
              className="mr-2"
              loading={assign.isPending && assign.variables.device === device.id}
              disabled={assign.isPending}
              onClick={() => assign.mutate({ device: device.id, person: person.id })}
            >
              {t('grant.assign', { device: device.name, who })}
            </Button>
          ))}
        >
          <span className="font-medium">{t('grant.nobodys', { who })}</span>. {t('grant.nobodysBody')}
        </Notice>
      )}
      {held && (
        <Notice
          action={
            <Link to={ROUTES.nodes} className={LINK}>
              {t('grant.devices')}
            </Link>
          }
        >
          {t(held.held === 'waiting' ? 'grant.waiting' : 'grant.isolated', { device: held.name })}
        </Notice>
      )}
      {rules.data?.policy_is_open && (
        <Notice
          action={
            <Link to={ROUTES.acls} className={LINK}>
              {t('grant.rules')}
            </Link>
          }
        >
          {t('grant.open', { who })}
        </Notice>
      )}
      <Refusal error={assign.error} />
    </div>
  );

  const failed = services.isError && !services.data ? services : before.isError && !before.data ? before : null;
  const loading = services.isPending || before.isPending || nodes.isPending;

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !saving && onClose()}
      title={t(done ? 'grant.done' : 'grant.title', { who })}
      hint={done ? undefined : t('grant.hint', { who })}
      footer={
        done || failed || loading ? (
          <Button variant={done ? 'primary' : 'ghost'} onClick={onClose}>
            {t('grant.close')}
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose} disabled={saving}>
              {t('grant.cancel')}
            </Button>
            <Button type="submit" form={formId} variant="primary" loading={saving} disabled={!ready}>
              {t('grant.button')}
            </Button>
          </>
        )
      }
    >
      {done ? (
        <div className="space-y-4 text-body text-content">
          <p>
            {t('grant.doneBody', { who, name: done.name })} {t('grant.levels', { who, name: done.name })}
          </p>
          {shut && <Notice>{t('grant.shut', { who, name: done.name, why: shut })}</Notice>}
          {notices}
          <p>
            <Link to={reachPath(person.id, done.id)} className={LINK}>
              {t('grant.check')}
            </Link>
          </p>
        </div>
      ) : failed ? (
        <ErrorState title={t('grant.loadFailed', { who })} error={failed.error} onRetry={() => void failed.refetch()} />
      ) : loading ? (
        <Skeleton lines={5} />
      ) : (
        <div className="space-y-5">
          {request && (
            <blockquote className="break-words border-l-2 border-border-strong pl-3 text-body text-content">
              «{request.wanted}»{request.reason && <span className="block text-ink-muted">{request.reason}</span>}
            </blockquote>
          )}
          {has.length > 0 && (
            <section aria-label={t('grant.has')}>
              <h3 className="text-label font-medium text-content">{t('grant.has')}</h3>
              <ul className="divide-y divide-border-subtle">
                {has.map(({ service: one, access: a }) => (
                  <li key={a.id} className="flex items-center justify-between gap-3 py-2">
                    <span className="min-w-0 break-words text-body text-content">
                      {one.name}
                      <span className="ml-2 text-caption text-ink-muted">
                        {a.subject === 'everyone' && `${t('grant.everyone')}, `}
                        {a.subject === 'group' && `${t('grant.group', { name: a.group_name })}, `}
                        {a.expires_at
                          ? t('card.until', { when: formatDateTime(i18n.language, a.expires_at) })
                          : t('card.noEnd')}
                      </span>
                    </span>
                    {a.subject === 'user' && (
                      <Button
                        size="sm"
                        disabled={withdraw.isPending}
                        aria-label={t('grant.revokeNamed', { who, name: one.name })}
                        onClick={() => withdraw.mutate({ service: one.id, access: a.id })}
                      >
                        {t('grant.revoke')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
              <Refusal error={withdraw.error} />
            </section>
          )}
          <form id={formId} className="space-y-4" onSubmit={(event) => void submit(event)}>
            {offered.length > 0 && (
              <FormField label={t('grant.what')} required>
                <Select
                  value={chosen || undefined}
                  onValueChange={(next) => next && choose(next)}
                  placeholder={t('access.choose')}
                  options={[
                    ...offered.map((s) => ({ value: s.id, label: s.name })),
                    { value: NEW, label: t('grant.new') }
                  ]}
                />
              </FormField>
            )}
            {isNew && (
              <>
                <FormField
                  label={t('grant.address')}
                  hint={t('grant.addressHint')}
                  error={typeof asked === 'string' ? t(`grant.${asked}`) : undefined}
                  required
                >
                  <Input
                    value={address}
                    onChange={(event) => setAddress(event.target.value)}
                    placeholder={t('grant.addressExample')}
                    maxLength={200}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                </FormField>
                {same && (
                  <Notice
                    action={
                      !mine(same) && (
                        <Button size="sm" onClick={() => choose(same.id)}>
                          {t('grant.useIt', { name: same.name })}
                        </Button>
                      )
                    }
                  >
                    {t('grant.exists', { name: same.name })}
                  </Notice>
                )}
                {place && !same && ways.length === 0 && (
                  <Notice
                    action={
                      <>
                        <CodeText copyable>{`${place.host}/32`}</CodeText>
                        {pickableDevices(devices)
                          .filter((n) => n.lan_networks?.length)
                          .map((n) => (
                            <p key={n.id} className="text-caption text-ink-muted">
                              {t('grant.allowedNow', { device: deviceName(n), networks: n.lan_networks?.join(', ') })}
                            </p>
                          ))}
                      </>
                    }
                  >
                    <span className="font-medium">{t('grant.notAllowed', { address: place.host })}</span>.{' '}
                    {t('grant.notAllowedFix')}
                  </Notice>
                )}
                {place && !same && ways.length > 1 && way && (
                  <FormField label={t('grant.via')} required>
                    <Select
                      value={way.id}
                      onValueChange={(next) => next && setThrough(next)}
                      options={ways.map((n) => ({ value: n.id, label: deviceName(n) }))}
                    />
                  </FormField>
                )}
                {place && !same && SHARED_PORTS.includes(place.port) && (
                  <Notice>{t('grant.manySites', { who })}</Notice>
                )}
                <FormField label={t('form.name')} required>
                  <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={64} />
                </FormField>
              </>
            )}
            {host && thing && !isOn(host) && (
              <Notice>{t('grant.offline', { device: deviceName(host), name: thing })}</Notice>
            )}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <FormField label={t('access.howLong')} hint={t('access.howLongHint')} required>
                <Select
                  value={length}
                  onValueChange={(next) => next && setLength(next as Length)}
                  options={[
                    ...LENGTH_KEYS.map((key) => ({ value: key, label: t(`length.${key}`) })),
                    { value: 'always', label: t('length.always') }
                  ]}
                />
              </FormField>
              <HoursFields value={hours} onChange={setHours} />
            </div>
            <Refusal error={give.error ?? create.error} />
          </form>
          {notices}
        </div>
      )}
    </Dialog>
  );
}
