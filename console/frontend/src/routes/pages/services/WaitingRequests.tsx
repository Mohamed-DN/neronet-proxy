import { Suspense, lazy, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { formatDuration } from '../../../i18n/format';
import type { Hours } from '../../../i18n/hours';
import { useDenyOpen, useOpenRequests, type OpenRequest } from '../../../services/queries/openRequests';
import { useAnswerRequest, type NetworkService } from '../../../services/queries/services';
import { useDecideSpace, useFileServers, useNewSpacePassword } from '../../../services/queries/spaces';
import { Button, Card, CardHeader } from '../../../ui';
import { hoursOf } from './AccessFields';
import { HoursChoice, HoursDetail } from './HoursFields';
import { Refusal } from './Refusal';
import { RequestRow } from './RequestRow';
import { lengthOf } from './serviceModel';
import { Hint } from '../../../ui/Hint';

const GrantDialog = lazy(() => import('./GrantDialog'));
const SpaceRequests = lazy(() => import('./FileServers').then((m) => ({ default: m.SpaceRequests })));

function lengthWords(t: TFunction<'services'>, language: string, minutes: number): string {
  const known = lengthOf(minutes);
  return known ? t(`length.${known}`) : (formatDuration(language, minutes * 60) ?? '');
}

/** Everybody who waits for an answer, in one place above the list: an access, a space, a new password of a space. */
export function WaitingRequests({ services, mayDecide }: { services: readonly NetworkService[]; mayDecide: boolean }) {
  const { t, i18n } = useTranslation('services');
  const answer = useAnswerRequest();
  const [hours, setHours] = useState<Record<string, Hours | null>>({});
  const open = useOpenRequests().data ?? [];
  const deny = useDenyOpen();
  const [granting, setGranting] = useState<OpenRequest | null>(null);
  const waiting = services.flatMap((service) => service.requests.map((request) => ({ service, request })));
  // A word of the server about the last request stays readable when its row has gone: both live as long as the card.
  const decide = useDecideSpace();
  const settle = useNewSpacePassword();
  const spaces = (useFileServers().data ?? []).flatMap((server) => server.spaces);
  const ofSpaces =
    spaces.filter((s) => s.status === 'waiting').length + spaces.filter((s) => s.password_asked_at).length;
  const count = waiting.length + open.length + ofSpaces;

  // Answered: the card goes at once, the dialog stays to say so.
  const shown = count > 0 || Boolean(answer.error ?? deny.error ?? decide.error ?? settle.error);

  return (
    <>
      {shown && (
        <Card className="pb-3 md:pb-3" data-testid="requests">
          <CardHeader as="h2" className="pb-2" title={t('requests.title', { count })} />
          <ul className="divide-y divide-border-subtle">
            {waiting.map(({ service, request }) => {
              const chosen = hours[request.id] ?? null;
              const about = { who: request.username, name: service.name };
              const choose = (next: Hours | null) => setHours({ ...hours, [request.id]: next });
              return (
                <RequestRow
                  key={request.id}
                  kind={t('requests.access')}
                  words={t('requests.line', { ...about, length: lengthWords(t, i18n.language, request.minutes) })}
                  when={request.created_at}
                  reason={request.reason}
                  note={
                    request.devices === 0 && (
                      <span className="inline-flex items-center gap-1 text-warning">
                        {t('trouble.noDevice')}
                        <Hint about={t('trouble.noDevice')}>{t('trouble.noDeviceBody')}</Hint>
                      </span>
                    )
                  }
                  actions={
                    mayDecide && (
                      <>
                        <HoursChoice beside value={chosen} onChange={choose} />
                        <Button
                          size="sm"
                          disabled={answer.isPending}
                          onClick={() => answer.mutate({ request: request.id, approve: false })}
                          aria-label={t('requests.denyNamed', about)}
                        >
                          {t('requests.deny')}
                        </Button>
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={answer.isPending || (chosen !== null && !(chosen.from && chosen.to))}
                          onClick={() => answer.mutate({ request: request.id, approve: true, ...hoursOf(chosen) })}
                          aria-label={t('requests.approveNamed', about)}
                        >
                          {t('requests.approve')}
                        </Button>
                      </>
                    )
                  }
                >
                  {mayDecide && chosen && (
                    <div className="max-w-sm">
                      <HoursDetail value={chosen} onChange={choose} />
                    </div>
                  )}
                </RequestRow>
              );
            })}
            {open.map((request) => {
              const about = { who: request.username, wanted: request.wanted };
              return (
                <RequestRow
                  key={request.id}
                  kind={t('requests.access')}
                  words={t('requests.open', about)}
                  when={request.created_at}
                  reason={request.reason}
                  actions={
                    mayDecide && (
                      <>
                        <Button
                          size="sm"
                          disabled={deny.isPending}
                          onClick={() => deny.mutate(request.id)}
                          aria-label={t('requests.denyOpen', about)}
                        >
                          {t('requests.deny')}
                        </Button>
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={() => setGranting(request)}
                          aria-label={t('requests.answerNamed', about)}
                        >
                          {t('requests.answer')}
                        </Button>
                      </>
                    )
                  }
                />
              );
            })}
            {(ofSpaces > 0 || Boolean(decide.error ?? settle.error)) && (
              <Suspense fallback={null}>
                <SpaceRequests mayDecide={mayDecide} decide={decide} settle={settle} />
              </Suspense>
            )}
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
