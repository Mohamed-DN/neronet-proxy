import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router';

import { useAuth } from '../../context/AuthContext';
import { ApiError } from '../../services/apiClient';
import { because } from '../../services/because';
import { useOrganization, useOrganizationModules, useUpdateOrganizationSettings } from '../../services/queries/users';
import { DeviceAdmissionCard } from './DeviceAdmissionCard';
import { OwnDevicesCard } from './OwnDevicesCard';
import { AccessMethodsCard } from './AccessMethodsCard';
import { AlertsCard } from './AlertsCard';
import { ConnectionOrderCard } from './ConnectionOrderCard';
import { EndingCard } from './EndingCard';
import { NameFilterCard } from './NameFilterCard';
import { GatewaysCard } from './GatewaysCard';
import { ProgramsCard } from './ProgramsCard';
import { QuantumCard } from './QuantumCard';
import { SharedConnectionCard } from './SharedConnectionCard';
import { ServerWatchCard } from './ServerWatchCard';
import { TelegramCard } from './TelegramCard';
import { SignedListCard } from './SignedListCard';
import { RestPolicyDialog } from './acl/RestPolicyDialog';
import { SETTINGS_GROUPS, type SettingsCard, type SettingsGroup } from './settings/cards';
import { SectionLine } from './settings/SectionLine';
import { effectiveRole, mayDecideAccess } from '../../services/roles';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  ErrorState,
  FormField,
  Input,
  PageHeader,
  Select,
  Skeleton,
  Tabs,
  Unsaved,
  useLayoutSize,
  useToast
} from '../../ui';

const MIN_STALENESS_SECONDS = 60;
const GROUPS = Object.keys(SETTINGS_GROUPS) as SettingsGroup[];

/**
 * The group in sight, and the card that the address names (`/settings#gateway`). What stands above that card is still
 * being fetched when the page opens and pushes it down, so it is brought back until it rests or the person moves.
 */
function useNamedCard() {
  const location = useLocation();
  const card = location.hash.slice(1);
  const named = GROUPS.find((group) => (SETTINGS_GROUPS[group] as readonly string[]).includes(card));
  const [group, setGroup] = useState<SettingsGroup>(named ?? 'everyday');

  useEffect(() => {
    if (!named) return;
    setGroup(named);
    let focused = false;
    const bring = () => {
      const heading = document.getElementById(card)?.querySelector('h2');
      if (!heading) return;
      document.getElementById(card)?.scrollIntoView?.();
      if (focused) return;
      focused = true;
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    };
    const every = setInterval(bring, 100);
    const stop = () => {
      clearInterval(every);
      clearTimeout(end);
      MOVES.forEach((move) => window.removeEventListener(move, stop));
    };
    const end = setTimeout(stop, 3000);
    MOVES.forEach((move) => window.addEventListener(move, stop, { passive: true }));
    return stop;
    // The key too: the same card can be asked for again.
  }, [card, named, location.key]);

  return [group, setGroup] as const;
}
const MOVES = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/**
 * The organisation's settings, read from and written to the control plane.
 *
 * This page used to be a form of switches -- onion circuits, ShadowTLS, VLESS
 * Reality, port hopping, MTU, cipher suite -- held in local state, whose "Apply"
 * button waited 400 ms and said it was done. None of it reached the control plane,
 * and several of the options did not exist anywhere. It now shows only settings the
 * control plane applies, and saves them with PUT /api/organizations/:id. What happens to
 * traffic without a rule goes the way of the access rules instead: checked, and asked first.
 */
export default function SettingsRoute() {
  const size = useLayoutSize();
  const [group, setGroup] = useNamedCard();
  const content = useRef<HTMLDivElement>(null);
  const { t } = useTranslation(['settings', 'ui']);
  const { user } = useAuth();
  const { notify } = useToast();
  // No fallback org: a session without one must not read or write a hard-coded organisation.
  const orgId = (user?.organization_id as string | undefined) || null;

  const org = useOrganization(orgId);
  const modules = useOrganizationModules(orgId);
  const update = useUpdateOrganizationSettings(orgId ?? '');

  const policy = org.data?.default_policy ?? 'deny';
  const [nextPolicy, setNextPolicy] = useState<'open' | 'deny' | null>(null);
  const [staleness, setStaleness] = useState('');

  const storedStaleness = String(org.data?.max_netmap_staleness_seconds ?? '');
  // Only when the stored number changes: an answer about something else must not undo what is being typed.
  useEffect(() => setStaleness(storedStaleness), [storedStaleness]);

  const stalenessValue = Number(staleness);
  const stalenessInvalid =
    staleness.trim() === '' || !Number.isInteger(stalenessValue) || stalenessValue < MIN_STALENESS_SECONDS;

  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!orgId || stalenessInvalid) return;
    try {
      // The number alone: with the policy beside it, an old tab would put back what somebody has since changed.
      await update.mutateAsync({ max_netmap_staleness_seconds: stalenessValue });
      notify(t('saved'), { tone: 'success' });
    } catch (err) {
      const message = err instanceof ApiError && err.status === 403 ? t('forbidden') : because(t('failed'), err);
      notify(message, { tone: 'danger' });
    }
  };

  if (!orgId) {
    return (
      <div className="space-y-6">
        <PageHeader title={t('title')} />
        <p role="alert" className="rounded-control bg-danger-subtle p-3 text-caption text-danger">
          {t('noOrganization')}
        </p>
      </div>
    );
  }

  if (org.isError) {
    return (
      <div className="space-y-6">
        <PageHeader title={t('title')} />
        <ErrorState title={t('loadError')} error={org.error} onRetry={() => org.refetch()} />
      </div>
    );
  }

  const regulated = org.data?.profile === 'regulated';

  const superAdmin = effectiveRole(user) === 'super-admin';
  const codes = Boolean(user?.totp_enabled);
  const cards: Record<SettingsCard, React.ReactNode> = {
    alerts: <AlertsCard />,
    telegram: <TelegramCard mayManage={superAdmin} codes={codes} />,
    watch: superAdmin && <ServerWatchCard codes={codes} />,
    admission: org.data && <DeviceAdmissionCard key={org.data.id} organization={org.data} />,
    gateway: <GatewaysCard user={user} />,
    filter: <NameFilterCard user={user} />,
    connection: superAdmin && <SharedConnectionCard orgId={orgId} />,
    policy: org.isLoading ? (
      <Skeleton lines={6} />
    ) : (
      <Card>
        <CardHeader as="h2" title={t('sectionPolicy')} hint={t('sectionPolicyDesc')} />
        <FormField label={t('sectionPolicy')} hideLabel>
          <Select
            value={policy}
            disabled={!mayDecideAccess(user)}
            onValueChange={(value) => value !== policy && setNextPolicy(value === 'open' ? 'open' : 'deny')}
            options={[
              { value: 'deny', label: t('policyDeny') },
              { value: 'open', label: t('policyOpen') }
            ]}
          />
        </FormField>
        <form onSubmit={save} className="mt-6 space-y-4">
          <FormField
            label={t('fieldStaleness')}
            hint={t('fieldStalenessHint')}
            error={staleness !== '' && stalenessInvalid ? t('stalenessInvalid') : null}
          >
            <Input
              type="number"
              min={MIN_STALENESS_SECONDS}
              step={1}
              mono
              value={staleness}
              invalid={staleness !== '' && stalenessInvalid}
              onChange={(e) => setStaleness(e.target.value)}
            />
          </FormField>

          <Unsaved when={staleness !== storedStaleness} what={t('fieldStaleness')} />
          <Button
            type="submit"
            aria-label={`${t('btnSave')}: ${t('fieldStaleness')}`}
            loading={update.isPending}
            loadingLabel={t('saving')}
            disabled={stalenessInvalid || staleness === storedStaleness}
          >
            {t('btnSave')}
          </Button>
        </form>
        {nextPolicy && (
          <RestPolicyDialog
            next={nextPolicy}
            onClose={() => setNextPolicy(null)}
            onSaved={() => notify(t('saved'), { tone: 'success' })}
          />
        )}
      </Card>
    ),
    own: org.data && mayDecideAccess(user) && <OwnDevicesCard key={org.data.id} organization={org.data} />,
    ending: org.data && <EndingCard key={org.data.id} organization={org.data} />,
    methods: <AccessMethodsCard orgId={orgId} user={user} />,
    programs: <ProgramsCard user={user} />,
    order: <ConnectionOrderCard user={user} />,
    signed: <SignedListCard orgId={orgId} user={user} />,
    quantum: org.data && <QuantumCard organization={org.data} />,
    level: !org.isLoading && (
      <Card>
        <CardHeader
          as="h2"
          title={t('sectionProfile')}
          hint={regulated ? t('profileRegulatedDesc') : t('profileStandardDesc')}
          actions={
            <Badge tone={regulated ? 'warning' : 'neutral'}>
              {regulated ? t('profileRegulated') : t('profileStandard')}
            </Badge>
          }
        />
      </Card>
    ),
    modules: !org.isLoading && (
      <Card>
        <CardHeader as="h2" title={t('sectionModules')} />
        {modules.isLoading ? (
          <Skeleton lines={3} />
        ) : modules.isError ? (
          <ErrorState title={t('modulesError')} error={modules.error} onRetry={() => modules.refetch()} />
        ) : (
          <ul className="space-y-2">
            {(modules.data ?? []).map((m) => (
              <li key={m.module_id} className="flex items-center justify-between text-body">
                <span className="text-content">{t(`moduleNames.${m.module_id}`, { defaultValue: m.module_id })}</span>
                <Badge tone={m.enabled ? 'success' : 'neutral'}>{m.enabled ? t('moduleOn') : t('moduleOff')}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>
    )
  };

  return (
    <div className="space-y-6">
      <PageHeader title={t('title')} />

      <div className="grid gap-10 xl:grid-cols-[15rem_minmax(0,1fr)]">
        {size === 'desktop' ? <SectionLine key={group} root={content} label={t('sections')} /> : null}
        <div ref={content} className="min-w-0 max-w-[56rem]">
          <Tabs
            label={t('groups.label')}
            value={group}
            onValueChange={(value) => setGroup(value as SettingsGroup)}
            keep
            items={GROUPS.map((value) => ({
              value,
              label: t(`groups.${value}`),
              content: (
                <div className="space-y-6">
                  {SETTINGS_GROUPS[value].map((card) => (
                    <section
                      key={card}
                      id={card}
                      data-card=""
                      className="scroll-mt-[calc(var(--top-bar-height,3.5rem)+2rem)] empty:hidden"
                    >
                      {cards[card]}
                    </section>
                  ))}
                </div>
              )
            }))}
          />
        </div>
      </div>
    </div>
  );
}
