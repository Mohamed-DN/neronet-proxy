import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatDate } from '../../i18n/format';
import { because } from '../../services/because';
import { useConnectKeys, useEndConnectKey, type ConnectKey } from '../../services/queries/connectKeys';
import { effectiveRole } from '../../services/roles';
import type { ConsoleUser } from '../../services/session';
import { Button, Card, CardHeader, ConfirmDialog, ErrorState, Row, RowList, Skeleton, useToast } from '../../ui';
import { ProgramKeyDialog } from './settings/ProgramKeyDialog';

/** Keys with which other programs read a little of this network (ADR 0084). */
export function ProgramsCard({ user }: { user: ConsoleUser | null }) {
  const { t, i18n } = useTranslation(['settings', 'ui']);
  const { notify } = useToast();
  const may = ['super-admin', 'owner', 'admin'].includes(effectiveRole(user) ?? '');
  const keys = useConnectKeys(may);
  const end = useEndConnectKey();
  const [making, setMaking] = useState(false);
  const [ending, setEnding] = useState<ConnectKey | null>(null);
  if (!may) return null;

  const day = (value: string) => formatDate(i18n.language, value);
  const about = (key: ConnectKey) =>
    key.ended_at && key.ended_why
      ? [t(`programs.ended.${key.ended_why}`, { when: day(key.ended_at) })]
      : [
          key.can
            .map((one) =>
              one === 'wake' && key.wakes
                ? t('programs.wakes', { name: key.wakes })
                : one === 'tell' && key.bot
                  ? t('programs.tells', { name: key.bot })
                  : t(`programs.short.${one}`)
            )
            .join(', '),
          t('programs.until', { when: day(key.expires_at) }),
          key.last_used_on ? t('programs.used', { when: day(key.last_used_on) }) : t('programs.unused')
        ];

  return (
    <Card>
      <CardHeader
        as="h2"
        title={t('programs.title')}
        hint={t('programs.hint')}
        actions={
          <Button size="sm" onClick={() => setMaking(true)}>
            {t('programs.make')}
          </Button>
        }
      />
      {keys.isLoading ? (
        <Skeleton lines={2} />
      ) : keys.isError || !keys.data ? (
        <ErrorState title={t('programs.loadError')} error={keys.error} onRetry={() => keys.refetch()} />
      ) : keys.data.length === 0 ? (
        <p className="text-body text-muted">{t('programs.none')}</p>
      ) : (
        <RowList label={t('programs.title')}>
          {keys.data.map((key) => (
            <Row
              key={key.id}
              title={key.name}
              meta={<span className="whitespace-normal">{about(key).join(' · ')}</span>}
              actions={
                key.ended_at ? undefined : (
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-label={t('programs.endLabel', { name: key.name })}
                    onClick={() => setEnding(key)}
                  >
                    {t('programs.end')}
                  </Button>
                )
              }
            />
          ))}
        </RowList>
      )}
      {making && <ProgramKeyDialog codes={Boolean(user?.totp_enabled)} onClose={() => setMaking(false)} />}
      <ConfirmDialog
        open={Boolean(ending)}
        onOpenChange={(open) => !open && setEnding(null)}
        title={t('programs.endTitle', { name: ending?.name ?? '' })}
        description={t('programs.endBody')}
        confirmLabel={t('programs.end')}
        tone="danger"
        busy={end.isPending}
        onConfirm={() =>
          ending &&
          end.mutate(ending.id, {
            onError: (err) => notify(because(t('failed'), err), { tone: 'danger' }),
            onSettled: () => setEnding(null)
          })
        }
      />
    </Card>
  );
}
