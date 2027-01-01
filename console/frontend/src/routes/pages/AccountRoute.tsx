import { lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';

import MyAccessCard from '../../components/MyAccessCard';
import SharedAccountCard from '../../components/SharedAccountCard';
import { PageHeader } from '../../ui';

const EmergencyPasswordsCard = lazy(() => import('../../components/EmergencyPasswordsCard'));
const DeadManCard = lazy(() => import('../../components/DeadManCard'));
const DeleteAccountCard = lazy(() => import('../../components/DeleteAccountCard'));

/** How whoever is signed in comes in: password, authenticator app, NeroID. The person's, so not among the organisation's settings. */
export default function AccountRoute() {
  const { t } = useTranslation('chrome');
  return (
    <div className="max-w-[56rem] space-y-6">
      <PageHeader title={t('nav.items.account')} />
      <MyAccessCard />
      <Suspense fallback={null}>
        <EmergencyPasswordsCard />
        <DeadManCard />
      </Suspense>
      <SharedAccountCard />
      <Suspense fallback={null}>
        <DeleteAccountCard />
      </Suspense>
    </div>
  );
}
