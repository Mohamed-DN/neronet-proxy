import { useTranslation } from 'react-i18next';

import { formatDateTime, formatRelativeTime } from '../../../i18n/format';
import { useReviewTouch, type DecoyTouch } from '../../../services/queries/decoys';
import { Badge, Button, Card, CardHeader } from '../../../ui';
import { DecoyRefusal } from './DecoyRefusal';

export interface AttemptsProps {
  touches: readonly DecoyTouch[];
  mayDecide: boolean;
  onBlock: (touch: DecoyTouch) => void;
}

/** Who tried a decoy and has not been looked at yet, whoever tried to use it first. */
export function Attempts({ touches, mayDecide, onBlock }: AttemptsProps) {
  const { t, i18n } = useTranslation('decoys');
  const review = useReviewTouch();
  const serious = touches.some((touch) => touch.spoke > 0);
  if (touches.length === 0 && !review.error) return null;

  return (
    <Card data-testid="decoy-attempts">
      <CardHeader
        as="h2"
        title={t('attempts.title', { count: touches.length })}
        description={t(serious ? 'attempts.serious' : 'attempts.looks')}
      />
      <ul className="divide-y divide-border-subtle">
        {touches.map((touch) => {
          const who = touch.source_name ?? t('attempts.somebody');
          const what = { who, kind: t(`as.${touch.kind}`), device: touch.device_name };
          return (
            <li key={touch.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className={touch.spoke > 0 ? 'text-body font-medium text-danger' : 'text-body text-content'}>
                  {t(touch.spoke > 0 ? 'attempts.used' : 'attempts.looked', what)}
                </p>
                <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-ink-muted">
                  <span title={formatDateTime(i18n.language, touch.last_at) ?? undefined}>
                    {formatRelativeTime(i18n.language, touch.last_at)}
                  </span>
                  {touch.person && <span>{t('attempts.person', { name: touch.person })}</span>}
                  <span>{t('attempts.times', { count: touch.opened })}</span>
                  {!touch.source_node_id && <span>{t('attempts.stranger')}</span>}
                  {touch.last_address && <span>{t('attempts.lastAddress', { address: touch.last_address })}</span>}
                  {touch.source_blocked && <Badge>{t('attempts.blocked')}</Badge>}
                </p>
              </div>
              {mayDecide && (
                <div className="flex flex-wrap gap-2">
                  {touch.source_node_id && (
                    <Button
                      variant="ghost"
                      disabled={review.isPending}
                      onClick={() => review.mutate({ id: touch.id, expected: true })}
                      aria-label={t('attempts.expectedNamed', { who })}
                    >
                      {t('attempts.expected')}
                    </Button>
                  )}
                  <Button
                    disabled={review.isPending}
                    onClick={() => review.mutate({ id: touch.id, expected: false })}
                    aria-label={t('attempts.doneNamed', what)}
                  >
                    {t('attempts.done')}
                  </Button>
                  {touch.source_node_id && !touch.source_blocked && (
                    <Button
                      variant={touch.spoke > 0 ? 'danger' : undefined}
                      onClick={() => onBlock(touch)}
                      aria-label={t('block.named', { who })}
                    >
                      {t('block.button')}
                    </Button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <DecoyRefusal error={review.error} />
    </Card>
  );
}
