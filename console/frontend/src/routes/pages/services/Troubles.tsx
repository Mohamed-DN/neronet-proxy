import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { formatRelativeTime } from '../../../i18n/format';
import { ServiceFindings } from '../../../portal/ServiceFindings';
import { useSettleTrouble } from '../../../services/queries/serviceCheck';
import type { NetworkService } from '../../../services/queries/services';
import { Button, Card, CardHeader } from '../../../ui';
import { reachPath } from '../../paths';
import { Refusal } from './Refusal';

/** What people could not open and sent, with what was found then (ADR 0079). */
export function Troubles({ services, mayDecide }: { services: readonly NetworkService[]; mayDecide: boolean }) {
  const { t, i18n } = useTranslation('services');
  const settle = useSettleTrouble();
  const all = services.flatMap((service) => (service.troubles ?? []).map((trouble) => ({ service, trouble })));
  if (all.length === 0 && !settle.error) return null;

  return (
    <Card className="border-warning/40">
      <CardHeader as="h2" title={t('check.sentTitle', { count: all.length })} />
      <ul className="divide-y divide-border-subtle">
        {all.map(({ service, trouble }) => {
          const about = { who: trouble.username, name: service.name };
          return (
            <li key={trouble.id} className="flex flex-wrap items-start justify-between gap-3 py-3">
              <div className="min-w-0 space-y-2">
                <p className="text-body font-medium text-content">{t('check.sent', about)}</p>
                <ServiceFindings found={trouble} who={trouble.username} />
                <p className="text-caption text-ink-muted">
                  {formatRelativeTime(i18n.language, trouble.told_at)}
                  {mayDecide && trouble.user_id && (
                    <Link
                      to={reachPath(trouble.user_id, service.id)}
                      aria-label={t('check.mapNamed', about)}
                      className="ml-3 text-ink underline underline-offset-4 focus-visible:outline-focus"
                    >
                      {t('check.map')}
                    </Link>
                  )}
                </p>
              </div>
              {mayDecide && (
                <Button
                  disabled={settle.isPending}
                  onClick={() => settle.mutate({ service: service.id, check: trouble.id })}
                  aria-label={t('check.settleNamed', about)}
                >
                  {t('check.settle')}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      <Refusal error={settle.error} />
    </Card>
  );
}
