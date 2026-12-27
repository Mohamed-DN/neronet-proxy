import { useTranslation } from 'react-i18next';

import MyAccessCard from '../../components/MyAccessCard';
import SharedAccountCard from '../../components/SharedAccountCard';
import { useAuth } from '../../context/AuthContext';
import { PageHeader } from '../../ui';

/** How whoever is signed in comes in: password, authenticator app, NeroID. The person's, so not among the organisation's settings. */
export default function AccountRoute() {
  const { t } = useTranslation(['chrome', 'access']);
  const { user } = useAuth();
  return (
    <div className="max-w-[56rem] space-y-6">
      <PageHeader title={t('nav.items.account')} hint={t('access:body', { name: user?.username })} />
      <MyAccessCard titled={false} />
      <SharedAccountCard />
    </div>
  );
}
