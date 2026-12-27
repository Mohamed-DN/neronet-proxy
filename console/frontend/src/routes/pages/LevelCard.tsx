import { useTranslation } from 'react-i18next';

import { useOrganizationModules } from '../../services/queries/users';
import type { Organization } from '../../services/types';
import { Badge, Card, CardHeader, ErrorState, Skeleton } from '../../ui';

/** How strict this organisation is, and which features that leaves. Decided by whoever runs the platform. */
export function LevelCard({ organization }: { organization: Organization }) {
  const { t } = useTranslation('settings');
  const modules = useOrganizationModules(organization.id);
  const regulated = organization.profile === 'regulated';
  return (
    <Card>
      <CardHeader
        as="h2"
        title={t('sectionProfile')}
        hint={t(regulated ? 'profileRegulatedDesc' : 'profileStandardDesc')}
        actions={
          <Badge tone={regulated ? 'warning' : 'neutral'}>
            {t(regulated ? 'profileRegulated' : 'profileStandard')}
          </Badge>
        }
      />
      <h3 className="mb-3 text-body font-semibold text-content">{t('sectionModules')}</h3>
      {modules.isLoading ? (
        <Skeleton lines={3} />
      ) : modules.isError ? (
        <ErrorState title={t('modulesError')} error={modules.error} onRetry={() => modules.refetch()} />
      ) : (
        <ul className="space-y-2">
          {(modules.data ?? []).map((m) => (
            <li key={m.module_id} className="flex items-center justify-between text-body">
              <span className="text-content">{t(`moduleNames.${m.module_id}`, { defaultValue: m.module_id })}</span>
              <Badge tone={m.enabled ? 'success' : 'neutral'}>{t(m.enabled ? 'moduleOn' : 'moduleOff')}</Badge>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
