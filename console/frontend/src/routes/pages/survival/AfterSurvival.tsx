import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatDateTime } from '../../../i18n/format';
import { changeFailed } from '../../../services/because';
import { useSettleStandIn, type Blocked, type Held, type StandIn } from '../../../services/queries/standIn';
import { Button, Card, CardHeader, ConfirmDialog, Row, RowList, useToast } from '../../../ui';
import { codeOf } from '../FormDialog';

type Asked = { id: string; name: string; what: 'unblock' | 'reject' };

/** What the standby server blocked, and what a blocked person made here meanwhile. Each only while there is something. */
export function AfterSurvival({ view }: { view: StandIn }) {
  const { t, i18n } = useTranslation(['survival', 'audit']);
  const { notify } = useToast();
  const settle = useSettleStandIn();
  const [asked, setAsked] = useState<Asked | null>(null);
  const closed = view.closed ?? [];
  const held = view.held ?? [];

  const when = (at: string | null) => formatDateTime(i18n.language, at);
  // The names of what somebody without the segment does not see are not in the answer, and are not hinted at here.
  const nameOf = ({ kind, person, devices }: Blocked) =>
    (kind === 'person' ? person : devices.join(', ')) || t(`gone.${kind}`);
  const called = ({ kind, name }: Held) =>
    kind === 'change' && name
      ? t([`audit:events.${name}`, `audit:events.${name.split('_')[0]}_`, 'audit:events.OTHER'])
      : name || t(`kinds.${kind}`);

  const act = (id: string, name: string, decision?: 'yes' | 'leave') =>
    settle.mutate(
      { id, decision },
      {
        onError: (error) =>
          notify(
            codeOf(error) === 'cannot_come_back'
              ? t('cannotReturn', { name })
              : codeOf(error).startsWith('already_')
                ? t('decided')
                : changeFailed(t('failed'), error),
            { tone: 'danger' }
          ),
        onSettled: () => setAsked(null)
      }
    );

  return (
    <>
      {closed.length > 0 && (
        <Card>
          <CardHeader as="h2" title={t('blocked')} />
          <RowList label={t('blocked')}>
            {closed.map((entry) => {
              const name = nameOf(entry);
              const also = entry.kind === 'person' ? entry.devices : [];
              return (
                <Row
                  key={entry.id}
                  title={name}
                  meta={[t(`kinds.${entry.kind}`), when(entry.closed_at), ...also].filter(Boolean).join(' · ')}
                  status={entry.lifted_at && <span className="text-body text-ink-muted">{t('unblocked')}</span>}
                  actions={
                    !entry.lifted_at && (
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-label={t('unblockLabel', { name })}
                        onClick={() => setAsked({ id: entry.id, name, what: 'unblock' })}
                      >
                        {t('unblock')}
                      </Button>
                    )
                  }
                />
              );
            })}
          </RowList>
        </Card>
      )}
      {held.length > 0 && (
        <Card>
          <CardHeader as="h2" title={t('waiting')} hint={t('waitingHint')} />
          <RowList label={t('waiting')}>
            {held.map((thing) => {
              const name = called(thing);
              return (
                <Row
                  key={thing.id}
                  title={name}
                  meta={[
                    t(`kinds.${thing.kind}`),
                    thing.because_of && t('by', { name: thing.because_of }),
                    when(thing.made_at),
                    !thing.stopped && t('applied')
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  actions={
                    thing.stopped ? (
                      <>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={settle.isPending}
                          aria-label={t('approveLabel', { name })}
                          onClick={() => act(thing.id, name, 'yes')}
                        >
                          {t('approve')}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={t('rejectLabel', { name })}
                          onClick={() => setAsked({ id: thing.id, name, what: 'reject' })}
                        >
                          {t('reject')}
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={settle.isPending}
                        aria-label={t('seenLabel', { name })}
                        onClick={() => act(thing.id, name, 'leave')}
                      >
                        {t('seen')}
                      </Button>
                    )
                  }
                />
              );
            })}
          </RowList>
        </Card>
      )}
      {asked && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && !settle.isPending && setAsked(null)}
          title={t(`${asked.what}Title`, { name: asked.name })}
          description={t(`${asked.what}Body`)}
          confirmLabel={t(asked.what)}
          tone={asked.what === 'reject' ? 'danger' : 'primary'}
          busy={settle.isPending}
          onConfirm={() => act(asked.id, asked.name, asked.what === 'reject' ? 'leave' : undefined)}
        />
      )}
    </>
  );
}
