import { lazy, Suspense, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Navigate, useLocation, useParams } from 'react-router';

import { useAuth } from '../../context/AuthContext';
import { useOrganization } from '../../services/queries/users';
import { effectiveRole } from '../../services/roles';
import type { ConsoleUser } from '../../services/session';
import type { Organization } from '../../services/types';
import { ErrorState, PageHeader, ReloadFailed, Skeleton, useLayoutSize } from '../../ui';
import { ROUTES } from '../paths';
import { AccessMethodsCard } from './AccessMethodsCard';
import { AloneCard } from './AloneCard';
import { ConnectionOrderCard } from './ConnectionOrderCard';
import { DeviceAdmissionCard } from './DeviceAdmissionCard';
import { EndingCard } from './EndingCard';
import { GatewaysCard } from './GatewaysCard';
import { LevelCard } from './LevelCard';
import { NameFilterCard } from './NameFilterCard';
import { OwnDevicesCard } from './OwnDevicesCard';
import { ProgramsCard } from './ProgramsCard';
import { QuantumCard } from './QuantumCard';
import { SharedConnectionCard } from './SharedConnectionCard';
import { SignedListCard } from './SignedListCard';
import { SplitDnsCard } from './SplitDnsCard';
import { folderOf, isCard, mayHaveCard, movedPath, type SettingsCard } from './settings/cards';
import { AllSettings, SettingsOverview, SettingsTree } from './settings/SettingsTree';

/** Most never open it. */
const SurvivalCard = lazy(() => import('./survival/SurvivalCard'));

type CardOf = (props: { org: Organization; user: ConsoleUser | null }) => React.ReactNode;

const CARD: Record<SettingsCard, CardOf> = {
  admission: ({ org }) => <DeviceAdmissionCard organization={org} />,
  signed: ({ org, user }) => <SignedListCard orgId={org.id} user={user} />,
  gateway: ({ user }) => <GatewaysCard user={user} />,
  methods: ({ org, user }) => <AccessMethodsCard orgId={org.id} user={user} />,
  order: ({ user }) => <ConnectionOrderCard user={user} />,
  quantum: ({ org }) => <QuantumCard organization={org} />,
  filter: ({ user }) => <NameFilterCard user={user} />,
  split: ({ user }) => <SplitDnsCard user={user} />,
  ending: ({ org }) => <EndingCard organization={org} />,
  own: ({ org }) => <OwnDevicesCard organization={org} />,
  connection: ({ org }) => <SharedConnectionCard orgId={org.id} />,
  programs: ({ user }) => <ProgramsCard user={user} />,
  alone: ({ org }) => <AloneCard organization={org} />,
  survival: ({ user }) => (
    <Suspense fallback={<Skeleton lines={6} />}>
      <SurvivalCard user={user} />
    </Suspense>
  ),
  level: ({ org }) => <LevelCard organization={org} />
};

/** One entry, with the folders beside it where there is room. */
function Entry({ card, org }: { card: SettingsCard; org: Organization }) {
  const { t } = useTranslation(['settings', 'command']);
  const { user } = useAuth();
  const size = useLayoutSize();
  const content = useRef<HTMLElement>(null);
  const Shown = CARD[card];
  // Whoever chose it lands on it, at its top.
  useEffect(() => {
    document.documentElement.scrollTop = 0;
    content.current?.focus({ preventScroll: true });
  }, [card]);
  return (
    <div className="grid gap-x-10 gap-y-4 xl:grid-cols-[17rem_minmax(0,1fr)]">
      {size === 'desktop' && <SettingsTree here={card} />}
      <section
        ref={content}
        tabIndex={-1}
        aria-label={t(`command:cards.${card}.title`)}
        className="min-w-0 max-w-[56rem] focus-visible:outline-none focus-visible:shadow-none"
      >
        {size !== 'desktop' && (
          <p className="mb-2 text-caption font-semibold text-ink-muted">{t(`folders.${folderOf(card)}.title`)}</p>
        )}
        {/* What is being typed for one organisation is nothing for another. */}
        <Shown key={`${card} ${org.id}`} org={org} user={user} />
      </section>
    </div>
  );
}

/**
 * The organisation's settings, read from and written to the control plane: folders by purpose, and one page for each entry
 * (`/settings/gateway`). It shows only settings that the control plane applies. What happens to traffic without a rule is
 * on the page of the access rules, and where alerts arrive under the alerts.
 */
export default function SettingsRoute() {
  const { t } = useTranslation(['settings', 'command']);
  const { user } = useAuth();
  const { card } = useParams();
  const { hash } = useLocation();
  // No fallback org: a session without one must not read or write a hard-coded organisation.
  const orgId = (user?.organization_id as string | undefined) || null;
  const org = useOrganization(orgId);

  if (card === undefined ? hash : !isCard(card) || !mayHaveCard(card, effectiveRole(user)))
    return <Navigate replace to={(card === undefined && movedPath(hash.slice(1))) || ROUTES.settings} />;

  return (
    <div className="space-y-6">
      {isCard(card) && <AllSettings />}
      <PageHeader title={t('title')} />
      {/* The window reads the organisation again when it gets the focus: a card open, or a key shown once, stays. */}
      {org.isError && org.data && (
        <ReloadFailed title={t('loadError')} error={org.error} onRetry={() => void org.refetch()} />
      )}
      {!orgId ? (
        <p role="alert" className="rounded-control bg-danger-subtle p-3 text-caption text-danger">
          {t('noOrganization')}
        </p>
      ) : !org.data ? (
        org.isError ? (
          <ErrorState title={t('loadError')} error={org.error} onRetry={() => org.refetch()} />
        ) : (
          <Skeleton lines={6} />
        )
      ) : isCard(card) ? (
        <Entry card={card} org={org.data} />
      ) : (
        <SettingsOverview organization={org.data} />
      )}
    </div>
  );
}
