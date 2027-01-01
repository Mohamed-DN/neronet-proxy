import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { apiRequest } from '../services/apiClient';

interface Answer {
  devices: string[];
  /** Domains that a home answers for any device of this person (ADR 0105). */
  domains?: string[];
}

/** Says to a person that a filter in somebody's home answers the names their devices ask for (ADR 0072). */
export default function NamesSeen() {
  const { t } = useTranslation('portal');
  const { data } = useQuery({
    queryKey: ['names-seen'],
    queryFn: ({ signal }): Promise<Answer> => apiRequest('/name-filter/mine', { signal })
  });
  if (!data?.devices?.length && !data?.domains?.length) return null;
  return (
    <div className="mt-6 space-y-2 text-body text-muted">
      {data.devices.length > 0 && <p>{t('me.namesSeen', { devices: data.devices.join(', ') })}</p>}
      {data.domains && data.domains.length > 0 && <p>{t('me.domainsSeen', { domains: data.domains.join(', ') })}</p>}
    </div>
  );
}
