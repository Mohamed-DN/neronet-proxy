import { useState } from 'react';
import { KeyRound, Pencil, Plus, Trash2, X } from '../../../ui/icons';
import { useTranslation } from 'react-i18next';

import { formatRelativeTime } from '../../../i18n/format';
import type { Person } from '../../../services/queries/members';
import type { NetworkService } from '../../../services/queries/services';
import {
  useCloseSpace,
  useDecideSpace,
  useFileServers,
  useNewSpacePassword,
  useRemoveFileServer,
  useSetSpaceRight,
  useTakeBackSpace,
  type FileServer,
  type ManagedSpace
} from '../../../services/queries/spaces';
import { failureText, spaceSize, usedOf } from '../../../services/spaceWords';
import { Button, Card, CardHeader, CodeText, ConfirmDialog, IconButton } from '../../../ui';
import { FileServerDialog, Problem, RightDialog, SizeDialog, TokenDialog } from './FileServerDialogs';

/** It looks every few seconds; after this long something is wrong. */
const AWAY_MS = 2 * 60_000;

type Open =
  | { what: 'add' }
  | { what: 'edit' | 'token' | 'right' | 'remove'; server: FileServer }
  | { what: 'size' | 'close'; server: FileServer; space: ManagedSpace };

/** People waiting for an answer, at the top of the page. */
export function SpaceRequests({ mayDecide }: { mayDecide: boolean }) {
  const { t, i18n } = useTranslation('spaces');
  const { data: servers = [] } = useFileServers();
  const decide = useDecideSpace();
  const waiting = servers.flatMap((server) =>
    server.spaces.filter((space) => space.status === 'waiting').map((space) => ({ server, space }))
  );
  if (waiting.length === 0 && !decide.error) return null;
  return (
    <Card className="border-warning/40" data-testid="space-requests">
      <CardHeader as="h2" title={t('requests.title', { count: waiting.length })} />
      <ul className="divide-y divide-border-subtle">
        {waiting.map(({ server, space }) => {
          const about = { who: space.username, name: space.name };
          return (
            <li key={space.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className="text-body text-content">
                  {t('requests.line', {
                    ...about,
                    size: spaceSize(i18n.language, space.size_gib),
                    server: server.name
                  })}
                </p>
                {space.reason && <p className="break-words text-body text-ink-muted">«{space.reason}»</p>}
                <p className="text-caption text-ink-muted">{formatRelativeTime(i18n.language, space.created_at)}</p>
              </div>
              {mayDecide && (
                <div className="flex gap-2">
                  <Button
                    disabled={decide.isPending}
                    onClick={() => decide.mutate({ id: space.id, approve: false })}
                    aria-label={t('requests.denyNamed', about)}
                  >
                    {t('requests.deny')}
                  </Button>
                  <Button
                    variant="primary"
                    disabled={decide.isPending}
                    onClick={() => decide.mutate({ id: space.id, approve: true })}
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
      <Problem error={decide.error} />
    </Card>
  );
}

/** Who waits for another password. Only the owner of the file server makes one, there. */
export function PasswordsWanted({ mayDecide }: { mayDecide: boolean }) {
  const { t } = useTranslation('spaces');
  const { data: servers = [] } = useFileServers();
  const settle = useNewSpacePassword();
  const lost = servers.flatMap((server) =>
    server.spaces.filter((space) => space.password_asked_at).map((space) => ({ server, space }))
  );
  if (lost.length === 0) return null;
  return (
    <Card className="border-warning/40">
      <CardHeader as="h2" title={t('lost.title')} description={t('lost.body')} />
      <ul className="divide-y divide-border-subtle">
        {lost.map(({ server, space }) => (
          <li key={space.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="min-w-0 space-y-1">
              <p className="text-body text-content">
                {t('lost.line', { who: space.username, name: space.name, server: server.name })}
              </p>
              <CodeText copyable>{`sudo nerofs-smb-bridge space-password ${space.name}`}</CodeText>
            </div>
            {mayDecide && (
              <Button disabled={settle.isPending} onClick={() => settle.mutate({ id: space.id, wanted: false })}>
                {t('token.done')}
              </Button>
            )}
          </li>
        ))}
      </ul>
      <Problem error={settle.error} />
    </Card>
  );
}

function Server({
  server,
  mayDecide,
  onOpen
}: {
  server: FileServer;
  mayDecide: boolean;
  onOpen: (open: Open) => void;
}) {
  const { t, i18n } = useTranslation('spaces');
  const right = useSetSpaceRight();
  const putAway = useTakeBackSpace();
  const about = { name: server.name };
  const away = !server.last_seen_at || Date.now() - Date.parse(server.last_seen_at) > AWAY_MS;
  const made = server.spaces.filter((space) => space.status !== 'waiting' && space.status !== 'denied');
  return (
    <section aria-label={server.name} className="border-t border-border-subtle py-5">
      {/* On a phone the icons go under the text instead of squeezing it. */}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-60 flex-1">
          <h3 className="break-words text-body font-semibold text-content">{server.name}</h3>
          <p className="break-words text-caption text-ink-muted">
            {t('server.line', { host: server.host, size: spaceSize(i18n.language, server.max_gib) })}
          </p>
          <p className={away ? 'text-caption text-warning' : 'text-caption text-ink-muted'}>
            {!server.last_seen_at
              ? t('server.never')
              : away
                ? t('server.away', { when: formatRelativeTime(i18n.language, server.last_seen_at) })
                : t('server.here')}
          </p>
        </div>
        {mayDecide && (
          <div className="flex shrink-0 gap-1">
            <IconButton
              icon={Pencil}
              size="sm"
              label={t('server.editTitle', about)}
              onClick={() => onOpen({ what: 'edit', server })}
            />
            <IconButton
              icon={KeyRound}
              size="sm"
              label={t('token.newTitle', about)}
              onClick={() => onOpen({ what: 'token', server })}
            />
            <IconButton
              icon={Trash2}
              size="sm"
              variant="danger"
              label={t('server.removeTitle', about)}
              onClick={() => onOpen({ what: 'remove', server })}
            />
          </div>
        )}
      </div>

      {mayDecide && server.storage_alerts === false && (
        <details className="mt-2 text-caption text-ink-muted">
          <summary className="cursor-pointer">{t('server.alerts')}</summary>
          <CodeText copyable>sudo nerofs-spaces alerts on</CodeText>
        </details>
      )}

      {server.unknown && (
        <div className="mt-3 space-y-1 text-caption text-warning">
          <p>{t('unknown')}</p>
          {server.unknown.map(({ name, number }) => (
            <CodeText key={number} copyable>{`sudo nerofs space close ${name} --id ${number}`}</CodeText>
          ))}
        </div>
      )}

      {made.length > 0 && (
        <ul className="mt-3 divide-y divide-border-subtle" aria-label={t('spacesOf', about)}>
          {made.map((space) => (
            <li key={space.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <p className="break-words text-body text-content">
                  {space.name}
                  {space.username && (
                    <span className="text-ink-muted">
                      {' · '}
                      {space.user_id ? space.username : t('personGone', { who: space.username })}
                    </span>
                  )}
                </p>
                <p className="text-caption text-ink-muted">
                  {usedOf(t, i18n.language, space)}
                  {space.status !== 'open' && ` · ${t(`status.${space.status as 'closed'}`)}`}
                  {space.resizing && ` · ${t('status.resizing')}`}
                </p>
                {(space.status === 'failed' || space.refused || space.missing) && (
                  <p className="text-caption text-warning">
                    {space.status === 'failed'
                      ? failureText(t, space.failure)
                      : t(space.stuck ? 'stuck' : space.missing ? 'missing' : 'refused')}
                  </p>
                )}
                {space.stuck && (
                  <CodeText copyable>{`sudo nerofs space close ${space.name} --id ${space.number}`}</CodeText>
                )}
                {space.status === 'closed' && !space.missing && mayDecide && (
                  <details className="text-caption text-ink-muted">
                    <summary className="cursor-pointer">{t('reopen')}</summary>
                    <CodeText copyable>
                      {`sudo nerofs space open ${space.name} --id ${space.number} && sudo nerofs-smb-bridge space-password ${space.name}`}
                    </CodeText>
                  </details>
                )}
              </div>
              {mayDecide &&
                (space.status === 'failed' || space.stuck || (space.status === 'closed' && space.missing)) && (
                  <Button size="sm" disabled={putAway.isPending} onClick={() => putAway.mutate(space.id)}>
                    {t('putAway')}
                  </Button>
                )}
              {mayDecide && space.status === 'open' && (
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    aria-label={t('size.changeNamed', { name: space.name })}
                    onClick={() => onOpen({ what: 'size', server, space })}
                  >
                    {t('size.change')}
                  </Button>
                  <Button
                    size="sm"
                    aria-label={t('closeNamed', { name: space.name })}
                    onClick={() => onOpen({ what: 'close', server, space })}
                  >
                    {t('closeSpace')}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      <div className="mt-4 space-y-3">
        <p className="text-body text-content">{t(server.everyone_may_ask ? 'right.everyone' : 'right.few')}</p>
        {server.rights.length > 0 && (
          <ul className="flex flex-wrap gap-2" aria-label={t('right.list')}>
            {server.rights.map((r) => (
              <li
                key={r.user_id}
                className="flex items-center gap-1 rounded-control bg-surface-sunken px-3 py-1 text-caption text-content"
              >
                {r.free_spaces > 0
                  ? t('right.free', {
                      who: r.username,
                      count: r.free_spaces,
                      size: spaceSize(i18n.language, r.free_gib)
                    })
                  : t('right.asks', { who: r.username })}
                {mayDecide && (
                  <IconButton
                    icon={X}
                    size="sm"
                    label={t('right.take', { who: r.username })}
                    disabled={right.isPending}
                    onClick={() => right.mutate({ id: server.id, user: r.user_id, right: null })}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
        {mayDecide && (
          <Button size="sm" onClick={() => onOpen({ what: 'right', server })}>
            {t('right.add')}
            <span className="sr-only">: {server.name}</span>
          </Button>
        )}
        <Problem error={right.error} />
      </div>
    </section>
  );
}

/** The file servers that make spaces, who may ask for one, and who has one (ADR 0071). */
export default function FileServers({
  services,
  people,
  mayDecide
}: {
  services: readonly NetworkService[];
  people: readonly Person[];
  mayDecide: boolean;
}) {
  const { t } = useTranslation('spaces');
  const { data: servers } = useFileServers();
  const close = useCloseSpace();
  const remove = useRemoveFileServer();
  const [open, setOpen] = useState<Open | null>(null);
  // An older control plane has none.
  if (!servers || (servers.length === 0 && !mayDecide)) return null;

  const shut = () => setOpen(null);
  const ask = (next: Open) => {
    close.reset();
    remove.reset();
    setOpen(next);
  };
  const ending = open?.what === 'close' || open?.what === 'remove' ? open : null;
  const work = ending?.what === 'close' ? close : remove;

  return (
    <>
      <Card data-testid="file-servers">
        <CardHeader
          as="h2"
          title={t('title')}
          hint={t('body')}
          actions={
            mayDecide && (
              <Button icon={Plus} onClick={() => ask({ what: 'add' })}>
                {t('server.add')}
              </Button>
            )
          }
        />
        {servers.map((server) => (
          <Server key={server.id} server={server} mayDecide={mayDecide} onOpen={ask} />
        ))}
      </Card>

      {(open?.what === 'add' || open?.what === 'edit') && (
        <FileServerDialog server={open.what === 'edit' ? open.server : undefined} services={services} onClose={shut} />
      )}
      {open?.what === 'token' && <TokenDialog server={open.server} onClose={shut} />}
      {open?.what === 'right' && <RightDialog server={open.server} people={people} onClose={shut} />}
      {open?.what === 'size' && <SizeDialog space={open.space} max={open.server.max_gib} onClose={shut} />}
      {ending && (
        <ConfirmDialog
          open
          onOpenChange={(next) => !next && !work.isPending && shut()}
          title={
            ending.what === 'close'
              ? t('closeTitle', { name: ending.space.name })
              : t('server.removeTitle', { name: ending.server.name })
          }
          description={t(ending.what === 'close' ? 'closeBody' : 'server.removeBody')}
          confirmLabel={t(ending.what === 'close' ? 'closeSpace' : 'server.remove')}
          tone="danger"
          busy={work.isPending}
          onConfirm={() =>
            work.mutate(ending.what === 'close' ? ending.space.id : ending.server.id, { onSuccess: shut })
          }
        >
          <Problem error={work.error} />
        </ConfirmDialog>
      )}
    </>
  );
}
