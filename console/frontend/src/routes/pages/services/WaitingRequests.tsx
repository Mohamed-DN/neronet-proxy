import { Suspense, lazy, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { formatDuration, formatRelativeTime } from '../../../i18n/format';
import type { Hours } from '../../../i18n/hours';
import { useDenyOpen, useOpenRequests, type OpenRequest } from '../../../services/queries/openRequests';
import { useAnswerRequest, type NetworkService } from '../../../services/queries/services';
import { Button, Card, CardHeader } from '../../../ui';
import { hoursOf } from './AccessFields';
import { HoursFields } from './HoursFields';
import { Refusal } from './Refusal';
import { lengthOf } from './serviceModel';
import { Hint } from '../../../ui/Hint';

const GrantDialog = lazy(() => import('./GrantDialog'));

function lengthWords(t: TFunction<'services'>, language: string, minutes: number): string {
  const known = lengthOf(minutes);
  return known ? t(`length.${known}`) : (formatDuration(language, minutes * 60) ?? '');
}

/** People waiting for an answer, above the list. */
export function WaitingRequests({ services, mayDecide }: { services: readonly NetworkService[]; mayDecide: boolean }) {
  const { t, i18n } = useTranslation('services');
  const answer = useAnswerRequest();
  const [hours, setHours] = useState<Record<string, Hours | null>>({});
  const open = useOpenRequests().data ?? [];
  const deny = useDenyOpen();
  const [granting, setGranting] = useState<OpenRequest | null>(null);
  const waiting = services.flatMap((service) => service.requests.map((request) => ({ service, request })));
  const count = waiting.length + open.length;

  // Answered: the card goes at once, the dialog stays to say so.
  const shown = count > 0 || Boolean(answer.error ?? deny.error);

  return (
    <>
      {shown && (
        <Card className="border-warning/40" data-testid="service-requests">
          <CardHeader as="h2" title={t('requests.title', { count })} />
          <ul className="divide-y divide-border-subtle">
            {waiting.map(({ service, request }) => {
              const chosen = hours[request.id] ?? null;
              const about = { who: request.username, name: service.name };
              return (
                <li key={request.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <p className="text-body text-content">
                      {t('requests.line', { ...about, length: lengthWords(t, i18n.language, request.minutes) })}
                    </p>
                    {request.reason && (
                      <p className="break-words text-body text-ink-muted">
                        «<bdi>{request.reason}</bdi>»
                      </p>
                    )}
                    <p className="text-caption text-ink-muted">
                      {formatRelativeTime(i18n.language, request.created_at)}
                    </p>
                    {request.devices === 0 && (
                      <p className="flex items-center gap-1 text-caption text-warning">
                        {t('trouble.noDevice')}
                        <Hint about={t('trouble.noDevice')}>{t('trouble.noDeviceBody')}</Hint>
                      </p>
                    )}
                  </div>
                  {mayDecide && (
                    <div className="grid w-full grid-cols-1 gap-4 sm:max-w-lg sm:grid-cols-2">
                      <HoursFields value={chosen} onChange={(next) => setHours({ ...hours, [request.id]: next })} />
                    </div>
                  )}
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
                        disabled={answer.isPending || (chosen !== null && !(chosen.from && chosen.to))}
                        onClick={() => answer.mutate({ request: request.id, approve: true, ...hoursOf(chosen) })}
                        aria-label={t('requests.approveNamed', about)}
                      >
                        {t('requests.approve')}
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
            {open.map((request) => {
              const about = { who: request.username, wanted: request.wanted };
              return (
                <li key={request.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <p className="break-words text-body text-content">{t('requests.open', about)}</p>
                    {request.reason && (
                      <p className="break-words text-body text-ink-muted">
                        «<bdi>{request.reason}</bdi>»
                      </p>
                    )}
                    <p className="text-caption text-ink-muted">
                      {formatRelativeTime(i18n.language, request.created_at)}
                    </p>
                  </div>
                  {mayDecide && (
                    <div className="flex gap-2">
                      <Button
                        disabled={deny.isPending}
                        onClick={() => deny.mutate(request.id)}
                        aria-label={t('requests.denyOpen', about)}
                      >
                        {t('requests.deny')}
                      </Button>
                      <Button
                        variant="primary"
                        onClick={() => setGranting(request)}
                        aria-label={t('requests.answerNamed', about)}
                      >
                        {t('requests.answer')}
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          <Refusal error={answer.error ?? deny.error} />
        </Card>
      )}
      {granting && (
        <Suspense fallback={null}>
          <GrantDialog
            person={{ id: granting.user_id, username: granting.username }}
            request={granting}
            onClose={() => setGranting(null)}
          />
        </Suspense>
      )}
    </>
  );
}
