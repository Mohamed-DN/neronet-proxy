import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { apiRequest } from '../services/apiClient';

interface Answer {
  devices: string[];
}

/** Says to a person that a filter in somebody's home answers the names their devices ask for (ADR 0072). */
export default function NamesSeen() {
  const { t } = useTranslation('portal');
  const { data } = useQuery({
    queryKey: ['names-seen'],
    queryFn: ({ signal }): Promise<Answer> => apiRequest('/name-filter/mine', { signal })
  });
  if (!data?.devices?.length) return null;
  return <p className="mt-6 text-body text-muted">{t('me.namesSeen', { devices: data.devices.join(', ') })}</p>;
}
