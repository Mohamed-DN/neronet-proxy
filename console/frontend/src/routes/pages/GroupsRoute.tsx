import { useContext, useState } from 'react';
import { KeyRound, Laptop, Pencil, Plus, Trash2, User, UserPlus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import AuthContext from '../../context/AuthContext';
import { useNodes } from '../../services/queries';
import {
  isUsed,
  useDeleteGroup,
  useGroupPreview,
  useGroups,
  useRemoveMember,
  type AccessGroup,
  type GroupMember
} from '../../services/queries/groups';
import { usePeople } from '../../services/queries/members';
import { useSharedConnection } from '../../services/queries/sharedSignIn';
import { effectiveRole, mayDecideAccess } from '../../services/roles';
import {
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  IconButton,
  PageHeader,
  Skeleton
} from '../../ui';
import { ImpactPanel } from './acl/ImpactPanel';
import { GroupDialog } from './groups/GroupDialog';
import { GroupRefusal } from './groups/GroupRefusal';
import { ProviderDialog, ProviderState } from './groups/ProviderPart';
import { UsedBy } from './groups/UsedBy';

type Open =
  | { what: 'create' }
  | { what: 'rename' | 'add' | 'delete' | 'provider'; group: AccessGroup }
  | { what: 'takeOut'; group: AccessGroup; member: GroupMember };

/** Groups (ADR 0082): people and devices under one name, for the lists of services and for rules. */
export default function GroupsRoute() {
  const { t } = useTranslation(['groups', 'ui']);
  const auth = useContext(AuthContext);
  const mayDecide = mayDecideAccess(auth?.user ?? null);
  // What NeroID may open here is decided by whoever may change the connection with it.
  const isPlatform = effectiveRole(auth?.user ?? null) === 'super-admin';
  const connection = useSharedConnection(isPlatform).data;
  const mayTie =
    isPlatform &&
    connection?.configured === true &&
    connection.enabled &&
    connection.organization_id === auth?.user?.organization_id;
  const groups = useGroups();
  const { data: nodes = [] } = useNodes();
  const people = usePeople(auth?.user);
  const remove = useDeleteGroup();
  const takeOut = useRemoveMember();
  const [open, setOpen] = useState<Open | null>(null);
  const close = () => setOpen(null);
  const ask = (next: Open) => {
    remove.reset();
    takeOut.reset();
    setOpen(next);
  };

  // Somebody taken out of a group that blocks reaches what it kept from them: told before it happens.
  const leaving = open?.what === 'takeOut' ? open : null;
  const preview = useGroupPreview(
    leaving && isUsed(leaving.group) ? { group: leaving.group.id, remove: leaving.member.id } : null,
    takeOut.isPending || takeOut.isSuccess
  );
  const deleting = open?.what === 'delete' ? open.group : null;

  const list = groups.data ?? [];
  const create = mayDecide && (
    <Button variant="primary" icon={Plus} onClick={() => ask({ what: 'create' })}>
      {t('create')}
    </Button>
  );

  return (
    <div className="space-y-6">
      <PageHeader title={t('title')} hint={t('description')} primaryAction={list.length > 0 ? create : undefined} />

      {groups.isPending ? (
        <Skeleton lines={6} />
      ) : groups.isError ? (
        <ErrorState title={t('loadFailed')} error={groups.error} onRetry={() => void groups.refetch()} />
      ) : list.length === 0 ? (
        <EmptyState title={t('empty.title')} body={t('empty.body')} action={create || undefined} />
      ) : (
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
          {list.map((group) => (
            <Card key={group.id} data-testid={`group-${group.id}`}>
              <CardHeader
                as="h2"
                title={group.name}
                description={group.follows ? t(`follows.${group.follows}Hint`) : group.description || undefined}
                actions={
                  mayDecide &&
                  !group.follows && (
                    <>
                      <IconButton
                        icon={Pencil}
                        label={t('card.rename', { name: group.name })}
                        size="sm"
                        onClick={() => ask({ what: 'rename', group })}
                      />
                      <IconButton
                        icon={Trash2}
                        label={t('card.delete', { name: group.name })}
                        variant="danger"
                        size="sm"
                        onClick={() => ask({ what: 'delete', group })}
                      />
                    </>
                  )
                }
              />
              {group.provider && <ProviderState provider={group.provider} />}
              {group.members.length === 0 ? (
                // Of a closed group the line above says all there is to say.
                !/closed|off/.test(group.provider?.state ?? '') && (
                  <p className="py-2 text-body text-ink-muted">
                    {t(group.provider ? 'provider.nobody' : 'card.nobody')}
                  </p>
                )
              ) : (
                <ul className="divide-y divide-border-subtle">
                  {group.members.map((member) => {
                    const Icon = member.user_id ? User : Laptop;
                    return (
                      <li key={member.id} className="flex items-center justify-between gap-3 py-2">
                        <p className="flex min-w-0 items-center gap-2 text-body text-content">
                          <Icon aria-hidden="true" className="h-4 w-4 shrink-0 text-ink-muted" />
                          <span className="min-w-0 break-words">{member.name}</span>
                          <span className="shrink-0 text-caption text-ink-muted">
                            {member.user_id ? t('card.devices', { count: member.devices ?? 0 }) : t('card.device')}
                          </span>
                        </p>
                        {mayDecide && !group.provider && !group.follows && (
                          <IconButton
                            icon={X}
                            label={t('card.takeOut', { who: member.name, name: group.name })}
                            size="sm"
                            onClick={() => ask({ what: 'takeOut', group, member })}
                          />
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              <div className="mt-2 flex flex-wrap gap-2">
                {mayDecide && !group.provider && !group.follows && (
                  <Button
                    size="sm"
                    aria-label={t('addTitle', { name: group.name })}
                    icon={UserPlus}
                    onClick={() => ask({ what: 'add', group })}
                  >
                    {t('card.add')}
                    <span className="sr-only">: {group.name}</span>
                  </Button>
                )}
                {(group.provider ? isPlatform : mayTie && !group.follows && group.members.length === 0) && (
                  <Button size="sm" icon={KeyRound} onClick={() => ask({ what: 'provider', group })}>
                    {t(group.provider ? 'provider.end' : 'provider.tie')}
                    <span className="sr-only">: {group.name}</span>
                  </Button>
                )}
              </div>
              <UsedBy uses={group.uses} />
            </Card>
          ))}
        </div>
      )}

      {(open?.what === 'create' || open?.what === 'rename' || open?.what === 'add') && (
        <GroupDialog
          mode={open.what}
          group={open.what === 'create' ? undefined : open.group}
          people={people}
          nodes={nodes}
          onClose={close}
        />
      )}
      {open?.what === 'provider' && <ProviderDialog group={open.group} onClose={close} />}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(next) => !next && !remove.isPending && close()}
        title={deleting ? t('delete.title', { name: deleting.name }) : ''}
        description={t(deleting && isUsed(deleting) ? 'delete.used' : 'delete.body')}
        confirmLabel={t('delete.confirm')}
        tone="danger"
        busy={remove.isPending}
        disabled={deleting !== null && isUsed(deleting)}
        onConfirm={() => deleting && remove.mutate(deleting.id, { onSuccess: close })}
      >
        {deleting && <UsedBy uses={deleting.uses} />}
        <GroupRefusal error={remove.error} />
      </ConfirmDialog>
      <ConfirmDialog
        open={leaving !== null}
        onOpenChange={(next) => !next && !takeOut.isPending && close()}
        title={leaving ? t('takeOut.title', { who: leaving.member.name, name: leaving.group.name }) : ''}
        description={t(leaving && isUsed(leaving.group) ? 'takeOut.used' : 'takeOut.unused')}
        confirmLabel={t('takeOut.confirm')}
        tone="danger"
        busy={takeOut.isPending}
        disabled={preview.isFetching}
        onConfirm={() =>
          leaving && takeOut.mutate({ id: leaving.group.id, member: leaving.member.id }, { onSuccess: close })
        }
      >
        {leaving && isUsed(leaving.group) && (
          <ImpactPanel
            state={{
              impact: preview.data,
              checking: preview.isFetching,
              error: preview.isError ? preview.error : null
            }}
          />
        )}
        <GroupRefusal error={takeOut.error} />
      </ConfirmDialog>
    </div>
  );
}
