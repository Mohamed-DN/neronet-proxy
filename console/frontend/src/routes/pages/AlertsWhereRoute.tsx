import { ArrowLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { useAuth } from '../../context/AuthContext';
import { useAlerts } from '../../services/queries/alerts';
import { effectiveRole } from '../../services/roles';
import { ErrorState, PageHeader, Skeleton } from '../../ui';
import { ROUTES } from '../paths';
import { AlertsCard } from './AlertsCard';
import { BotsCard } from './BotsCard';
import { ServerWatchCard } from './ServerWatchCard';

/** Everything that decides where alerts arrive: the bots, the device outside, and the browsers of the person at the page. */
export default function AlertsWhereRoute() {
  const { t } = useTranslation(['alerts', 'chrome']);
  const { user } = useAuth();
  const runsIt = effectiveRole(user) === 'super-admin';
  const alerts = useAlerts();
  const codes = Boolean(user?.totp_enabled);
  return (
    <div className="max-w-[56rem] space-y-6">
      <Link
        to={ROUTES.alerts}
        className="inline-flex min-h-9 items-center gap-2 rounded-control text-body font-medium text-ink hover:underline focus-visible:outline-focus max-xl:min-h-11"
      >
        <ArrowLeft aria-hidden="true" className="h-4 w-4" />
        {t('chrome:nav.items.alerts')}
      </Link>
      <PageHeader title={t('whereTitle')} />
      {/* The cards draw what they were told, and nothing without an answer: then the page was only its title. */}
      {!alerts.data && alerts.isError && <ErrorState error={alerts.error} onRetry={() => void alerts.refetch()} />}
      {alerts.isLoading && <Skeleton lines={4} />}
      <BotsCard mayManage={runsIt} codes={codes} />
      {runsIt && <ServerWatchCard codes={codes} />}
      <AlertsCard />
    </div>
  );
}
