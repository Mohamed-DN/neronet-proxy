import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { ArrowLeft } from 'lucide-react';

import { useAuth } from '../../context/AuthContext';
import { effectiveRole } from '../../services/roles';
import { PageHeader } from '../../ui';
import { ROUTES } from '../paths';
import { AlertsCard } from './AlertsCard';
import { ServerWatchCard } from './ServerWatchCard';
import { TelegramCard } from './TelegramCard';

/** Where alerts arrive: this browser and others, Telegram, and the device that speaks when the server cannot. */
export default function AlertsWhereRoute() {
  const { t } = useTranslation(['alerts', 'chrome']);
  const { user } = useAuth();
  const superAdmin = effectiveRole(user) === 'super-admin';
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
      <AlertsCard />
      <TelegramCard mayManage={superAdmin} codes={codes} />
      {superAdmin && <ServerWatchCard codes={codes} />}
    </div>
  );
}
