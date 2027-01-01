import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { formatDate } from '../../i18n/format';
import { because } from '../../services/because';
import { useConnectKeys, useEndConnectKey, type ConnectKey } from '../../services/queries/connectKeys';
import {
  MANAGE_AREAS,
  useEndManageKey,
  useKeepManageKey,
  useManageKeys,
  type ManageArea,
  type ManageKey,
  type ManageLevel
} from '../../services/queries/manageKeys';
import { effectiveRole } from '../../services/roles';
import type { ConsoleUser } from '../../services/session';
import { Button, Card, CardHeader, ConfirmDialog, ErrorState, Row, RowList, Skeleton, useToast } from '../../ui';
import { ProgramKeyDialog } from './settings/ProgramKeyDialog';

type Kind = 'read' | 'manage';
const AREAS = Object.keys(MANAGE_AREAS) as ManageArea[];

/** Keys with which other programs read a little of this network (ADR 0084), or prepare changes of it (ADR 0108). */
export function ProgramsCard({ user }: { user: ConsoleUser | null }) {
  const { t, i18n } = useTranslation(['settings', 'ui', 'manage']);
  const { notify } = useToast();
  const may = ['super-admin', 'owner', 'admin'].includes(effectiveRole(user) ?? '');
  const keys = useConnectKeys(may);
  const managing = useManageKeys(may);
  const endRead = useEndConnectKey();
  const endManage = useEndManageKey();
  const keep = useKeepManageKey();
  const [making, setMaking] = useState(false);
  const [ending, setEnding] = useState<{ id: string; name: string; kind: Kind } | null>(null);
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

  const areas = (key: ManageKey, level: ManageLevel) => {
    const names = AREAS.filter((area) => key.can[area] === level).map((area) => t(`manage:area.${area}`).toLowerCase());
    return names.length > 0 ? [t(`manage:list.${level}`, { areas: names.join(', ') })] : [];
  };
  const aboutManage = (key: ManageKey) => {
    if (key.ended_at && key.ended_why) {
      const when = { when: day(key.ended_at) };
      return key.ended_why === 'password' || key.ended_why === 'unused'
        ? [t(`manage:list.ended.${key.ended_why}`, when)]
        : [t(`programs.ended.${key.ended_why}`, when)];
    }
    return [
      `${t('manage:kinds.manage')}: ${[...areas(key, 'write'), ...areas(key, 'read')].join('; ')}`,
      key.expires_at ? t('programs.until', { when: day(key.expires_at) }) : t('manage:list.noEnd'),
      key.last_used_on ? t('programs.used', { when: day(key.last_used_on) }) : t('programs.unused'),
      ...(key.waits_for_sign_in ? [t('manage:list.signIn')] : [])
    ];
  };

  const end = ending?.kind === 'manage' ? endManage : endRead;
  const failed = (err: unknown) => notify(because(t('failed'), err), { tone: 'danger' });
  const error = keys.error ?? managing.error;
  const loaded = keys.data && managing.data !== undefined;
  const revoke = (key: { id: string; name: string }, kind: Kind) => (
    <Button
      size="sm"
      variant="secondary"
      aria-label={t('programs.endLabel', { name: key.name })}
      onClick={() => setEnding({ id: key.id, name: key.name, kind })}
    >
      {t('programs.end')}
    </Button>
  );
  const row = (key: ConnectKey | ManageKey, kind: Kind, words: string[], more?: ReactNode) => (
    <Row
      key={key.id}
      title={key.name}
      meta={[words[0], words.slice(1).join(', ')].filter(Boolean).map((line) => (
        <span key={line} className="block whitespace-normal">
          {line}
        </span>
      ))}
      actions={
        key.ended_at ? undefined : (
          <>
            {more}
            {revoke(key, kind)}
          </>
        )
      }
    />
  );
  // Those that ended stand last, whatever they were for.
  const rows = [false, true].flatMap((over) => [
    ...(managing.data ?? [])
      .filter((key) => Boolean(key.ended_at) === over)
      .map((key) =>
        row(
          key,
          'manage',
          aboutManage(key),
          key.still_needed && (
            <>
              <span className="text-body text-content">{t('manage:list.needed')}</span>
              <Button
                size="sm"
                variant="secondary"
                aria-label={t('manage:list.keepLabel', { name: key.name })}
                loading={keep.isPending && keep.variables === key.id}
                onClick={() => keep.mutate(key.id, { onError: failed })}
              >
                {t('manage:list.keep')}
              </Button>
            </>
          )
        )
      ),
    ...(keys.data ?? []).filter((key) => Boolean(key.ended_at) === over).map((key) => row(key, 'read', about(key)))
  ]);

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
      {error && !loaded ? (
        <ErrorState
          title={t('programs.loadError')}
          error={error}
          onRetry={() => void Promise.all([keys.refetch(), managing.refetch()])}
        />
      ) : !loaded ? (
        <Skeleton lines={2} />
      ) : rows.length === 0 ? (
        <p className="text-body text-muted">{t('programs.none')}</p>
      ) : (
        <RowList label={t('programs.title')}>{rows}</RowList>
      )}
      {making && (
        <ProgramKeyDialog
          codes={Boolean(user?.totp_enabled)}
          manages={Boolean(managing.data)}
          onClose={() => setMaking(false)}
        />
      )}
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
            onError: failed,
            onSettled: () => setEnding(null)
          })
        }
      />
    </Card>
  );
}
