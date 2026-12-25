import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { formatDuration, formatRelativeTime } from '../../../i18n/format';
import { useAnswerRequest, type NetworkService } from '../../../services/queries/services';
import { Button, Card, CardHeader } from '../../../ui';
import { Refusal } from './Refusal';
import { lengthOf } from './serviceModel';
import { Hint } from '../../../ui/Hint';

function lengthWords(t: TFunction<'services'>, language: string, minutes: number): string {
  const known = lengthOf(minutes);
  return known ? t(`length.${known}`) : (formatDuration(language, minutes * 60) ?? '');
}

/** People waiting for an answer, above the list. */
export function WaitingRequests({ services, mayDecide }: { services: readonly NetworkService[]; mayDecide: boolean }) {
  const { t, i18n } = useTranslation('services');
  const answer = useAnswerRequest();
  const waiting = services.flatMap((service) => service.requests.map((request) => ({ service, request })));
  if (waiting.length === 0 && !answer.error) return null;

  return (
    <Card className="border-warning/40" data-testid="service-requests">
      <CardHeader as="h2" title={t('requests.title', { count: waiting.length })} />
      <ul className="divide-y divide-border-subtle">
        {waiting.map(({ service, request }) => {
          const about = { who: request.username, name: service.name };
          return (
            <li key={request.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className="text-body text-content">
                  {t('requests.line', { ...about, length: lengthWords(t, i18n.language, request.minutes) })}
                </p>
                {request.reason && <p className="break-words text-body text-ink-muted">«{request.reason}»</p>}
                <p className="text-caption text-ink-muted">{formatRelativeTime(i18n.language, request.created_at)}</p>
                {request.devices === 0 && (
                  <p className="flex items-center gap-1 text-caption text-warning">
                    {t('trouble.noDevice')}
                    <Hint about={t('trouble.noDevice')}>{t('trouble.noDeviceBody')}</Hint>
                  </p>
                )}
              </div>
              {mayDecide && (
                <div className="flex gap-2">
                  <Button
                    disabled={answer.isPending}
                    onClick={() => answer.mutate({ request: request.id, approve: false })}
                    aria-label={t('requests.denyNamed', about)}
                  >
                    {t('requests.deny')}
                  </Button>
                  <Button
                    variant="primary"
                    disabled={answer.isPending}
                    onClick={() => answer.mutate({ request: request.id, approve: true })}
                    aria-label={t('requests.approveNamed', about)}
                  >
                    {t('requests.approve')}
                  </Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <Refusal error={answer.error} />
    </Card>
  );
}
